/**
 * Pure building blocks: names, settings, validation, resolution order, cache, query/body parsers,
 * responses, screens, messages, access checks and the query helpers.
 */
import { CacheRepository, type CacheStore, MemoryCacheStore } from '@strutvane/framework'
import type { Actor, PermissionProvider } from '@strutvane/framework/contracts'
import { defineMessages, type Messages } from '@strutvane/framework/core'
import { runWithTenant } from '@strutvane/framework/database'
import { describe, expect, it, vi } from 'vitest'
import { allowed, PERMISSION_TIMEOUT_MS, scopeOf } from '../src/access.ts'
import { cacheKey, OverrideCache, readDictionary, readTimes } from '../src/cache.ts'
import { SourceCatalog } from '../src/catalog.ts'
import {
  errorName,
  issue,
  isTenantRequired,
  isTranslationsError,
  isUniqueViolation,
  PROBLEMS,
  TranslationsError,
} from '../src/errors.ts'
import { parseFieldsBody, parseImportBody, parseValueBody } from '../src/http/body.ts'
import {
  parseBundleQuery,
  parseExportQuery,
  parseMissingQuery,
  parseNoQuery,
  parseStringsQuery,
} from '../src/http/query.ts'
import { bundleResponse, json, matchesEtag, problem, problemFrom } from '../src/http/respond.ts'
import { TRANSLATIONS_MESSAGES, TRANSLATIONS_MESSAGES_EN } from '../src/messages.ts'
import {
  isInternalTable,
  modelNameFor,
  parseRef,
  refOf,
  sideTableFor,
  tableSingular,
} from '../src/names.ts'
import { mayRecord } from '../src/policy.ts'
import {
  MAX_MATCH_LENGTH,
  MAX_SORT,
  sortByTranslation,
  type TranslationConstraint,
  whereTranslation,
} from '../src/query.ts'
import { lookupLocales, resolveTemplate } from '../src/resolve.ts'
import { missingScreen, screenRegistrations, stringsScreen } from '../src/screens.ts'
import { isPlainObject, matchesPrefix, resolveSettings } from '../src/settings.ts'
import { isoOf } from '../src/store.ts'
import {
  canonicalOrUndefined,
  checkLocale,
  checkMessage,
  checkText,
  codePoints,
  hasForbiddenHtml,
  placeholdersOf,
} from '../src/validate.ts'
import { actor, TENANT_A, TENANT_B } from './helpers/app.ts'

function caught(work: () => unknown): TranslationsError {
  try {
    work()
  } catch (error) {
    if (error instanceof TranslationsError) return error
    throw error
  }
  throw new Error('expected a TranslationsError')
}

describe('names', () => {
  it('parses refs and refuses malformed ones', () => {
    expect(parseRef('fr~nav.home')).toEqual({ locale: 'fr', key: 'nav.home' })
    expect(parseRef('pt-BR~a~b')).toBeUndefined()
    expect(parseRef('~nav.home')).toBeUndefined()
    expect(parseRef('fr')).toBeUndefined()
    expect(parseRef('f!~nav')).toBeUndefined()
    expect(parseRef(`fr~${'a'.repeat(200)}`)).toBeUndefined()
    expect(refOf('fr', 'nav.home')).toBe('fr~nav.home')
  })

  it('derives side tables and model names the framework way', () => {
    expect(sideTableFor('posts')).toEqual({ table: 'post_translations', foreignKey: 'post_id' })
    expect(sideTableFor('categories').table).toBe('category_translations')
    expect(tableSingular('addresses')).toBe('address')
    expect(modelNameFor('blog_posts')).toBe('BlogPost')
    expect(isInternalTable('users')).toBe(true)
    expect(isInternalTable('team_settings')).toBe(true)
    expect(isInternalTable('translation_overrides')).toBe(true)
    expect(isInternalTable('posts')).toBe(false)
  })
})

describe('settings', () => {
  it('has safe defaults', () => {
    const settings = resolveSettings(undefined)
    expect(settings).toMatchObject({
      locales: ['en'],
      fallbackLocale: 'en',
      path: '/api/_translations',
      bundle: { public: true, include: ['*'] },
      html: [],
      maxValueLength: 2000,
      maxFieldLength: 10000,
      maxImportKeys: 5000,
      cacheTtl: 300,
      cacheStore: null,
      permissions: { view: 'translations.view', update: 'translations.update' },
      routes: true,
      screens: true,
    })
  })

  it('canonicalises locales and resolves models', () => {
    const settings = resolveSettings({
      locales: ['EN', 'pt-br', 'en'],
      models: {
        posts: { fields: ['title', 'title', 'body'] },
        deals: { fields: ['name'], model: 'Opportunity', table: 'deal_texts', foreignKey: 'deal' },
      },
      permissions: { update: 'i18n.edit' },
      bundle: { public: false },
      cacheStore: 'redis',
    })
    expect(settings.locales).toEqual(['en', 'pt-BR'])
    expect(settings.models['posts']).toEqual({
      table: 'posts',
      model: 'Post',
      fields: ['title', 'body'],
      sideTable: 'post_translations',
      foreignKey: 'post_id',
    })
    expect(settings.models['deals']?.sideTable).toBe('deal_texts')
    expect(settings.permissions).toEqual({ view: 'translations.view', update: 'i18n.edit' })
    expect(settings.bundle).toEqual({ public: false, include: ['*'] })
    expect(settings.cacheStore).toBe('redis')
  })

  it.each([
    [null, 'ok'],
    ['nope', '(root) must be an object'],
    [{ models: [] }, 'models must be an object'],
    [{ locale: ['en'] }, 'locale must be one of the known settings'],
    [{ fallbackLocale: 'english!' }, 'fallbackLocale must be a language tag'],
    [{ locales: [] }, 'locales must be a non-empty list'],
    [{ locales: ['fr'] }, 'locales must be a list that includes the fallbackLocale'],
    [{ locales: ['en', 3] }, 'locales.1 must be a language tag'],
    [{ models: { Posts: { fields: ['a'] } } }, 'models.Posts must be a table name'],
    [{ models: { users: { fields: ['name'] } } }, 'models.users must be an app table'],
    [{ models: { posts: 'yes' } }, 'models.posts must be an object'],
    [{ models: { posts: { fields: ['a'], pivot: 'x' } } }, 'models.posts.pivot must be one of'],
    [{ models: { posts: { fields: [] } } }, 'models.posts.fields must be a non-empty list'],
    [{ models: { posts: { fields: ['Title'] } } }, 'models.posts.fields must be a non-empty list'],
    [
      { models: { posts: { fields: ['id'] } } },
      'models.posts.fields must be columns other than id',
    ],
    [{ models: { posts: { fields: ['a'], model: 'post' } } }, 'models.posts.model must be'],
    [
      { models: { posts: { fields: ['a'], foreignKey: 'locale' } } },
      'foreignKey must be a column other',
    ],
    [
      { models: { posts: { fields: ['a'] }, post_translations: { fields: ['a'] } } },
      'models.posts.table must be a table of its own',
    ],
    [
      {
        models: { posts: { fields: ['a'] }, deals: { fields: ['a'], table: 'post_translations' } },
      },
      'models.deals.table must be a table no other model uses',
    ],
    [
      { models: { posts: { fields: ['a'], table: 'users' } } },
      'models.posts.table must be a table of its own',
    ],
    [{ path: 'api' }, 'path must be a path such as'],
    [{ path: '/api/translations' }, 'path must be a path whose last segment starts with _'],
    [{ bundle: true }, 'bundle must be an object'],
    [{ bundle: { open: true } }, 'bundle.open must be one of public, include'],
    [{ bundle: { include: ['<script>'] } }, 'bundle.include must be a list'],
    [{ html: 'all' }, 'html must be a list'],
    [{ maxValueLength: 0 }, 'maxValueLength must be a whole number from 1 to 10000'],
    [{ maxFieldLength: 1.5 }, 'maxFieldLength must be a whole number'],
    [{ maxImportKeys: 20001 }, 'maxImportKeys must be a whole number from 1 to 20000'],
    [{ cacheTtl: -1 }, 'cacheTtl must be a whole number from 0'],
    [{ cacheStore: 'Bad Store' }, 'cacheStore must be null'],
    [{ permissions: 'all' }, 'permissions must be { view, update }'],
    [{ permissions: { admin: 'x.y' } }, 'permissions.admin must be one of view, update'],
    [{ permissions: { view: 'everything' } }, 'permissions.view must be a permission'],
    [{ routes: 'yes' }, 'routes must be true or false'],
  ])('refuses %j', (input, message) => {
    if (message === 'ok') {
      expect(resolveSettings(input).locales).toEqual(['en'])
      return
    }
    const error = caught(() => resolveSettings(input))
    expect(error.code).toBe('translations_invalid_config')
    expect(error.message).toContain(message)
  })

  it('matches key prefixes and plain objects', () => {
    expect(matchesPrefix('ui.list.empty', ['ui.'])).toBe(true)
    expect(matchesPrefix('nav.home', ['ui.'])).toBe(false)
    expect(matchesPrefix('nav.home', ['*'])).toBe(true)
    expect(matchesPrefix('<bad>', ['*'])).toBe(false)
    expect(isPlainObject(Object.create(null))).toBe(true)
    expect(isPlainObject(new Date())).toBe(false)
    expect(isPlainObject([])).toBe(false)
  })
})

describe('validation', () => {
  it('checks text: type, NFC, invisible characters, length in code points', () => {
    expect(checkText(3, ['value'], 10)).toEqual({
      issues: [expect.objectContaining({ code: 'invalid_type' })],
    })
    expect(checkText('Cafe\u0301', ['value'], 10)).toEqual({ value: 'Café' })
    expect(checkText('a\nb\tc', ['value'], 10)).toEqual({ value: 'a\nb\tc' })
    expect(checkText('क्\u200Dष', ['value'], 10)).toEqual({ value: 'क्\u200Dष' })
    for (const bad of [
      '\u202E',
      '\u2066',
      '\u200B',
      '\u0000',
      '\u001B',
      '\uE000',
      '\u2028',
      '\uD800',
      '\u00AD',
    ])
      expect(checkText(`a${bad}b`, ['value'], 10)).toMatchObject({
        issues: [{ code: 'invalid_characters' }],
      })
    expect(checkText('👍👍', ['value'], 2)).toEqual({ value: '👍👍' })
    expect(checkText('👍👍👍', ['value'], 2)).toMatchObject({ issues: [{ code: 'too_long' }] })
    expect(codePoints('a👍')).toBe(2)
  })

  it('finds placeholders at any depth, ignoring # and literal braces', () => {
    expect(
      [...placeholdersOf('{count, plural, one {# item} other {# items}} for {name}')].sort(),
    ).toEqual(['count', 'name'])
    expect([...placeholdersOf('{n, plural, =0 {none} other {{who} has #}}')].sort()).toEqual([
      'n',
      'who',
    ])
    expect([...placeholdersOf('{ } {1x} {a b} unclosed {name')]).toEqual([])
    // Like the framework's formatter: a malformed argument is literal, its inner braces are not.
    expect([...placeholdersOf('{x, select, a {b}}')]).toEqual(['b'])
    expect([...placeholdersOf('{x, plural, bogus {y}}')]).toEqual(['y'])
    expect([...placeholdersOf('{x, plural, one {open')]).toEqual([])
    expect([...placeholdersOf('{a.b-c}')]).toEqual(['a.b-c'])
  })

  it('allows only the inline tag set, and only when asked', () => {
    expect(hasForbiddenHtml('a < b and c > d', false)).toBe(false)
    expect(hasForbiddenHtml('<b>x</b>', false)).toBe(true)
    expect(hasForbiddenHtml('<b>x</b><br/><code>y</code>', true)).toBe(false)
    for (const bad of [
      '<b class="x">',
      '<a href="javascript:x">',
      '<!-- x -->',
      '<?php',
      '</script>',
      '<svg onload=x>',
      '<B>x</B><img>',
    ])
      expect(hasForbiddenHtml(bad, true)).toBe(true)
  })

  it('checks messages: syntax, placeholders, HTML', () => {
    const rules = { source: 'Invoice {number} created.', max: 100, html: ['html.'] }
    expect(checkMessage('invoices.created', 'Facture {number}', ['value'], rules)).toEqual({
      value: 'Facture {number}',
    })
    expect(checkMessage('invoices.created', 'Facture', ['value'], rules)).toMatchObject({
      issues: [{ code: 'placeholder_missing', message: expect.stringContaining('{number}') }],
    })
    const unknown = checkMessage('invoices.created', '{number} {evil}', ['value'], rules)
    expect(unknown).toMatchObject({ issues: [{ code: 'placeholder_unknown' }] })
    expect(JSON.stringify(unknown)).not.toContain('evil')
    expect(
      checkMessage('invoices.created', '{number, plural, one {x}', ['value'], rules),
    ).toMatchObject({
      issues: [{ code: 'malformed_message' }],
    })
    expect(checkMessage('html.x', '<b>{number}</b>', ['value'], rules)).toEqual({
      value: '<b>{number}</b>',
    })
    expect(checkMessage('ui.x', '<b>{number}</b>', ['value'], rules)).toMatchObject({
      issues: [{ code: 'html_not_allowed' }],
    })
    expect(checkMessage('k', 'free', ['value'], { ...rules, source: undefined })).toEqual({
      value: 'free',
    })
    expect(checkMessage('k', 5, ['value'], rules)).toMatchObject({
      issues: [{ code: 'invalid_type' }],
    })
  })

  it('checks locales', () => {
    const rules = { locales: ['en', 'pt-BR'], fallbackLocale: 'en' }
    expect(checkLocale('PT-br', ['locale'], rules)).toEqual({ value: 'pt-BR' })
    expect(checkLocale('fr', ['locale'], rules)).toMatchObject({
      issues: [{ code: 'locale_not_allowed' }],
    })
    expect(checkLocale('x', ['locale'], rules)).toMatchObject({
      issues: [{ code: 'invalid_locale' }],
    })
    expect(checkLocale(['en'], ['locale'], rules)).toMatchObject({
      issues: [{ code: 'invalid_locale' }],
    })
    expect(checkLocale('en', ['locale'], { ...rules, refuseSource: true })).toMatchObject({
      issues: [{ code: 'source_locale' }],
    })
    expect(canonicalOrUndefined('en-us')).toBe('en-US')
    expect(canonicalOrUndefined(3)).toBeUndefined()
  })
})

function messages(): Messages {
  const en: Record<string, string> = {
    'nav.home': 'Home',
    'nav.settings': 'Settings',
    'a.b': 'A {x}',
  }
  const fr: Record<string, string> = { 'nav.home': 'Accueil' }
  const pt: Record<string, string> = { 'nav.home': 'Início' }
  const by: Record<string, Record<string, string>> = { en, fr, pt }
  const chain = (locale: string): string[] => [
    ...new Set([locale, locale.split('-')[0] ?? locale, 'en']),
  ]
  return {
    resolve: (key, lookup) => {
      for (const l of chain(lookup?.locale ?? 'en')) {
        const hit = by[l]?.[key]
        if (hit !== undefined) return hit
      }
      return undefined
    },
    format: (key) => key,
    has: (key, lookup) => chain(lookup?.locale ?? 'en').some((l) => by[l]?.[key] !== undefined),
    locales: () => Object.keys(by),
    missingKeys: (locale) =>
      Object.keys(en)
        .filter(
          (key) =>
            ![locale, locale.split('-')[0] ?? locale].some((l) => by[l]?.[key] !== undefined),
        )
        .sort(),
  }
}

describe('source catalog and resolution', () => {
  it('lists keys, sources and coverage, with registered sources', () => {
    const catalog = new SourceCatalog(messages, 'en')
    expect(catalog.keys()).toEqual(['a.b', 'nav.home', 'nav.settings'])
    expect(catalog.source('nav.home')).toBe('Home')
    expect(catalog.source('nope')).toBeUndefined()
    expect(catalog.covers('nav.home', 'fr-CA')).toBe(true)
    expect(catalog.covers('nav.settings', 'fr')).toBe(false)
    catalog.register([
      defineMessages('en', { 'ui.list.empty': 'Nothing here.' }),
      defineMessages('fr', { 'ui.list.empty': 'Rien.' }),
    ])
    expect(catalog.has('ui.list.empty')).toBe(true)
    expect(catalog.source('ui.list.empty')).toBe('Nothing here.')
    expect(catalog.covers('ui.list.empty', 'fr-CA')).toBe(true)
    expect(catalog.code('ui.list.empty', 'fr-CA')).toBe('Rien.')
    expect(catalog.code('ui.list.empty', 'de')).toBe('Nothing here.')
    expect(catalog.code('nope', 'de')).toBeUndefined()
    expect(caught(() => catalog.register([{ locale: 'en', messages: { '<x>': 'y' } }])).code).toBe(
      'translations_invalid_config',
    )
    expect(
      caught(() => catalog.register([{ locale: 'en', messages: { a: 3 } } as never])).code,
    ).toBe('translations_invalid_config')
    expect(caught(() => catalog.register([null as never])).code).toBe('translations_invalid_config')
  })

  it('resolves in the documented order', () => {
    const catalog = new SourceCatalog(messages, 'en')
    const none = Object.create(null) as Record<string, string>
    const layers: Record<
      string,
      { app: Record<string, string>; tenant: Record<string, string> | undefined }
    > = {
      'pt-BR': { app: none, tenant: undefined },
      pt: { app: none, tenant: undefined },
      en: {
        app: { 'nav.home': 'Start', 'nav.settings': 'Prefs' },
        tenant: { 'nav.settings': 'Team prefs' },
      },
    }
    const at = (l: string) => layers[l]
    expect(lookupLocales('pt-BR', 'en')).toEqual(['pt-BR', 'pt', 'en'])
    expect(lookupLocales('en', 'en')).toEqual(['en'])
    expect(resolveTemplate('nav.home', 'pt-BR', catalog, at)).toEqual({
      template: 'Início',
      origin: 'code',
    })
    expect(resolveTemplate('nav.settings', 'pt-BR', catalog, at)).toEqual({
      template: 'Team prefs',
      origin: 'tenant',
    })
    expect(resolveTemplate('nav.home', 'en', catalog, at)).toEqual({
      template: 'Start',
      origin: 'app',
    })
    expect(resolveTemplate('a.b', 'pt-BR', catalog, at)).toEqual({
      template: 'A {x}',
      origin: 'code',
    })
    expect(resolveTemplate('zzz', 'pt-BR', catalog, at)).toEqual({
      template: undefined,
      origin: 'none',
    })
    expect(resolveTemplate('nav.home', 'pt-BR', catalog, () => undefined).origin).toBe('code')
  })
})

class MapStore {
  readonly map = new Map<string, unknown>()
  readonly tenants: string[] = []
  fail = false
  async get(key: string): Promise<unknown> {
    if (this.fail) throw new Error('down')
    return this.map.get(key)
  }
  async put(key: string, value: unknown): Promise<void> {
    if (this.fail) throw new Error('down')
    this.map.set(key, value)
  }
  async forget(key: string): Promise<void> {
    if (this.fail) throw new Error('down')
    this.map.delete(key)
  }
  forTenant(tenant: string): MapStore {
    this.tenants.push(tenant)
    return this
  }
}

describe('cache', () => {
  it('caches update times beside the templates, and one forget clears both', async () => {
    const cache = new OverrideCache({ store: new MapStore() as unknown as CacheStore, ttl: 60 })
    const app = { kind: 'app' } as const
    await cache.put(app, 'fr', { 'nav.home': 'Accueil' })
    await cache.putTimes(app, 'fr', { 'nav.home': '2026-12-28T00:00:00.000Z', other: null })
    expect(await cache.getTimes(app, 'fr')).toEqual({
      'nav.home': '2026-12-28T00:00:00.000Z',
      other: null,
    })
    expect(cacheKey(app, 'fr', 'times')).not.toBe(cacheKey(app, 'fr'))
    await cache.forget(app, 'fr')
    expect(await cache.get(app, 'fr')).toBeUndefined()
    expect(await cache.getTimes(app, 'fr')).toBeUndefined()
    expect(readTimes({ a: 1 })).toBeUndefined()
    expect(readTimes([])).toBeUndefined()
    expect(readTimes(null)).toBeUndefined()
  })

  it('keeps app entries app-wide on the framework repository, so one forget clears every tenant', async () => {
    const repo = new CacheRepository({
      store: new MemoryCacheStore({ clock: { now: () => Date.now() } }),
      name: 'default',
      clock: { now: () => Date.now() },
    })
    const cache = new OverrideCache({ store: repo, ttl: 300 })
    await runWithTenant(TENANT_A, () => cache.put({ kind: 'app' }, 'fr', { 'nav.home': 'OLD' }))
    expect(await cache.get({ kind: 'app' }, 'fr')).toEqual({ 'nav.home': 'OLD' })
    await cache.forget({ kind: 'app' }, 'fr')
    expect(await runWithTenant(TENANT_A, () => cache.get({ kind: 'app' }, 'fr'))).toBeUndefined()
    await cache.put({ kind: 'tenant', tenant: TENANT_A }, 'fr', { 'nav.home': 'A' })
    expect(
      await runWithTenant(TENANT_B, () => cache.get({ kind: 'tenant', tenant: TENANT_B }, 'fr')),
    ).toBeUndefined()
    expect(await cache.get({ kind: 'tenant', tenant: TENANT_A }, 'fr')).toEqual({ 'nav.home': 'A' })
  })

  it('keys never collide across scopes, tenants or locales', () => {
    const keys = new Set([
      cacheKey({ kind: 'app' }, 'fr'),
      cacheKey({ kind: 'tenant', tenant: TENANT_A }, 'fr'),
      cacheKey({ kind: 'tenant', tenant: TENANT_B }, 'fr'),
      cacheKey({ kind: 'app' }, 'de'),
    ])
    expect(keys.size).toBe(4)
    expect(cacheKey({ kind: 'tenant', tenant: TENANT_A.toUpperCase() }, 'fr')).toBe(
      cacheKey({ kind: 'tenant', tenant: TENANT_A }, 'fr'),
    )
  })

  it('stores, re-checks and bypasses a failing store', async () => {
    const store = new MapStore()
    const warn = vi.fn()
    const logger = { warn } as unknown as ConstructorParameters<typeof OverrideCache>[0]['logger']
    const cache = new OverrideCache({
      store: store as unknown as CacheStore,
      ttl: 60,
      ...(logger === undefined ? {} : { logger }),
    })
    await cache.put({ kind: 'tenant', tenant: TENANT_A }, 'fr', { a: 'b' })
    expect(store.tenants).toEqual([TENANT_A])
    expect(await cache.get({ kind: 'tenant', tenant: TENANT_A }, 'fr')).toEqual({ a: 'b' })
    store.map.set(cacheKey({ kind: 'app' }, 'fr'), { a: 3 })
    expect(await cache.get({ kind: 'app' }, 'fr')).toBeUndefined()
    await cache.forget({ kind: 'tenant', tenant: TENANT_A }, 'fr')
    expect(await cache.get({ kind: 'tenant', tenant: TENANT_A }, 'fr')).toBeUndefined()
    store.fail = true
    expect(await cache.get({ kind: 'app' }, 'fr')).toBeUndefined()
    await cache.put({ kind: 'app' }, 'fr', {})
    await cache.forget({ kind: 'app' }, 'fr')
    expect(warn).toHaveBeenCalledTimes(3)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('down')
  })

  it('reads only string dictionaries', () => {
    expect(readDictionary({ a: 'b' })).toEqual({ a: 'b' })
    expect(readDictionary(['a'])).toBeUndefined()
    expect(readDictionary(null)).toBeUndefined()
    expect(readDictionary('x')).toBeUndefined()
    expect(Object.getPrototypeOf(readDictionary({ a: 'b' }))).toBeNull()
  })
})

describe('query and body parsers', () => {
  const p = (q: string) => new URLSearchParams(q)
  it('parses the strings list strictly', () => {
    expect(parseStringsQuery(p('locale=fr&q=nav.&overridden=true&cursor=nav.a&limit=10'))).toEqual({
      locale: 'fr',
      q: 'nav.',
      overridden: true,
      cursor: 'nav.a',
      limit: 10,
    })
    expect(parseStringsQuery(p('q=&overridden=0'))).toMatchObject({
      q: undefined,
      overridden: false,
      limit: 50,
    })
    for (const bad of [
      'x=1',
      'locale=fr&locale=de',
      'limit=0',
      'limit=101',
      'limit=abc',
      'cursor=<x>',
      'q=a%20b',
      'overridden=maybe',
      'locale=f',
    ])
      expect(() => parseStringsQuery(p(bad))).toThrow(TranslationsError)
    expect(caught(() => parseStringsQuery(p('locale=<script>'))).message).not.toContain('<script>')
  })

  it('parses the other queries', () => {
    expect(parseMissingQuery(p('locale=pt-BR&limit=5'))).toEqual({
      locale: 'pt-BR',
      cursor: undefined,
      limit: 5,
    })
    expect(parseBundleQuery(p(''))).toBeUndefined()
    expect(parseExportQuery(p('locale=fr&effective=1'))).toEqual({ locale: 'fr', effective: true })
    expect(() => parseExportQuery(p(''))).toThrow(/locale is required/)
    expect(() => parseNoQuery(p('a=1'))).toThrow(/takes no query parameters/)
  })

  it('checks bodies for shape, never echoing unknown keys', () => {
    expect(parseValueBody({ value: 'x' })).toBe('x')
    const unknown = caught(() => parseValueBody({ value: 'x', '<evil>': 1 }))
    expect(unknown.issues.map((i) => i.code)).toEqual(['unknown_key'])
    expect(JSON.stringify(unknown.issues)).not.toContain('evil')
    expect(caught(() => parseValueBody({})).issues[0]?.code).toBe('required')
    expect(caught(() => parseValueBody([])).issues[0]?.code).toBe('invalid_type')
    expect(
      caught(() => parseValueBody(JSON.parse('{"__proto__": {"value": 1}}'))).issues.map(
        (i) => i.code,
      ),
    ).toEqual(['unknown_key', 'required'])
    expect(parseImportBody({ locale: 'fr', messages: {} })).toEqual({
      locale: 'fr',
      messages: {},
      mode: 'merge',
      dryRun: false,
    })
    expect(
      parseImportBody({ locale: 'fr', messages: {}, mode: 'replace', dryRun: true }).mode,
    ).toBe('replace')
    expect(
      caught(() => parseImportBody({ mode: 'wipe', dryRun: 'yes' })).issues.map((i) => i.code),
    ).toEqual(['required', 'required', 'invalid_mode', 'invalid_type'])
    expect(parseFieldsBody({ fields: { a: 'b' } })).toEqual({ a: 'b' })
    expect(caught(() => parseFieldsBody({ field: {} })).issues.map((i) => i.code)).toEqual([
      'unknown_key',
      'required',
    ])
  })
})

describe('responses', () => {
  it('answers problems and JSON with defensive headers', async () => {
    const res = json(200, { a: 1 })
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(json(204, null).status).toBe(204)
    const p = problem('translations_not_found')
    expect(p.headers.get('content-type')).toBe('application/problem+json')
    expect(await p.json()).toMatchObject({ code: 'translations_not_found', status: 404 })
    const withIssues = problemFrom(
      new TranslationsError('translations_validation_failed', {
        issues: [issue(['value'], 'required'), issue(['value'], 'too_long', { max: 3 })],
      }),
    )
    expect(await withIssues.json()).toMatchObject({
      status: 422,
      fieldErrors: {
        value: ['The value is required.', 'The value may have at most 3 characters.'],
      },
    })
  })

  it('serves bundles with an ETag and a weak-comparison 304', () => {
    const bundle = { etag: '"abc"', body: '{}' }
    const ok = bundleResponse(bundle, null)
    expect(ok.status).toBe(200)
    expect(ok.headers.get('etag')).toBe('"abc"')
    expect(ok.headers.get('cache-control')).toBe('private, no-cache')
    expect(ok.headers.get('vary')).toBe('Accept-Language, Cookie, Authorization')
    expect(bundleResponse(bundle, 'W/"abc"').status).toBe(304)
    expect(bundleResponse(bundle, '"x", "abc"').status).toBe(304)
    expect(bundleResponse(bundle, '"x"').status).toBe(200)
    expect(matchesEtag('*', '"abc"')).toBe(true)
    expect(matchesEtag(`"abc",${' '.repeat(3000)}`, '"abc"')).toBe(false)
  })
})

describe('errors', () => {
  it('recognises errors by shape and logs names only', () => {
    expect(isTranslationsError(new TranslationsError('translations_forbidden'))).toBe(true)
    expect(isTranslationsError(new Error('x'))).toBe(false)
    const named = (name: string, code?: string) => Object.assign(new Error('m'), { name, code })
    expect(isTenantRequired(named('TenantRequiredError'))).toBe(true)
    expect(isTenantRequired(named('Error', 'tenant_required'))).toBe(true)
    expect(isTenantRequired('x')).toBe(false)
    for (const code of ['23505', 'SQLITE_CONSTRAINT_UNIQUE', 'ER_DUP_ENTRY', 'unique_violation'])
      expect(isUniqueViolation(named('Error', code))).toBe(true)
    expect(isUniqueViolation(named('UniqueViolationError'))).toBe(true)
    expect(isUniqueViolation(named('Error', '42P01'))).toBe(false)
    expect(isUniqueViolation({})).toBe(false)
    expect(errorName(new TypeError('secret'))).toBe('TypeError')
    expect(errorName('x')).toBe('string')
    for (const [code, problemOf] of Object.entries(PROBLEMS)) {
      expect(code.startsWith('translations_')).toBe(true)
      expect(problemOf.hint.length).toBeGreaterThan(10)
    }
    expect(isoOf('2026-12-28T10:00:00Z')).toBe('2026-12-28T10:00:00.000Z')
    expect(isoOf(new Date(Number.NaN))).toBeNull()
    expect(isoOf('nope')).toBeNull()
    expect(isoOf(null)).toBeNull()
  })
})

describe('screens and messages', () => {
  const settings = resolveSettings({ locales: ['en', 'fr', 'pt-BR'] })
  it('builds two read-only screens whose labels are catalog keys', () => {
    const strings = stringsScreen(settings)
    expect(strings.list.endpoint).toBe('/api/_translations/strings')
    expect(strings.detail?.endpoint).toBe('/api/_translations/strings/{ref}')
    expect(strings.tabs?.map((tab) => tab.filters)).toEqual([
      { locale: 'en' },
      { locale: 'fr' },
      { locale: 'pt-BR' },
    ])
    const missing = missingScreen(settings)
    expect(missing.tabs?.map((tab) => tab.id)).toEqual(['fr', 'pt-br'])
    const keys =
      JSON.stringify([strings, missing]).match(/"key":"translations\.[a-z_]+\.[a-z_]+"/g) ?? []
    for (const found of keys.filter((k) => !k.includes('translations.locale.'))) {
      const key = found.slice(7, -1)
      expect(TRANSLATIONS_MESSAGES[key], key).toBeTypeOf('string')
    }
    expect(screenRegistrations(settings).map((r) => r.permission)).toEqual([
      'translations.view',
      'translations.view',
    ])
    expect(missingScreen(resolveSettings(undefined)).filters?.[0]).toMatchObject({
      param: 'locale',
    })
  })

  it('has a catalog entry for every problem', () => {
    expect(TRANSLATIONS_MESSAGES_EN.locale).toBe('en')
    for (const code of Object.keys(PROBLEMS))
      expect(TRANSLATIONS_MESSAGES[`translations.problem.${code}.title`]).toBeTypeOf('string')
  })
})

describe('access', () => {
  const logger = { warn: vi.fn() }
  const provider = (can: PermissionProvider['can']): PermissionProvider =>
    ({ can, filterFor: async () => ({ kind: 'deny' }) }) as unknown as PermissionProvider

  it('takes the scope from the request, never trusting a stamped tenant', async () => {
    expect(scopeOf(actor('1'), { tenancy: false })).toBe('app')
    expect(scopeOf(actor('1'), { tenancy: true })).toBe('app')
    expect(caught(() => scopeOf(actor('1', [], TENANT_A), { tenancy: true })).code).toBe(
      'translations_tenant_required',
    )
    expect(caught(() => scopeOf(actor('1', [], TENANT_A), { tenancy: false })).code).toBe(
      'translations_tenant_required',
    )
    await runWithTenant(TENANT_A, async () => {
      expect(scopeOf(actor('1', [], TENANT_A), { tenancy: true })).toBe('tenant')
      expect(scopeOf(actor('1'), { tenancy: true })).toBe('tenant')
      expect(caught(() => scopeOf(actor('1', [], TENANT_B), { tenancy: true })).code).toBe(
        'translations_forbidden',
      )
    })
  })

  it('allows only an explicit { allowed: true }', async () => {
    const who: Actor = actor('1')
    const ask = (p: PermissionProvider | undefined) =>
      allowed({ permissions: () => p, logger }, who, 'translations.view', {})
    expect(await ask(undefined)).toBe(false)
    expect(await ask(provider(async () => ({ allowed: true, reason: 'ok' })))).toBe(true)
    expect(await ask(provider(async () => ({ allowed: false, reason: 'no' })))).toBe(false)
    expect(await ask(provider(async () => ({ allowed: 1 }) as never))).toBe(false)
    expect(await ask(provider(async () => null as never))).toBe(false)
    expect(
      await ask(
        provider(() => {
          throw new Error('sync throw')
        }),
      ),
    ).toBe(false)
    expect(logger.warn).toHaveBeenCalled()
  })

  it('refuses a check slower than the budget', async () => {
    vi.useFakeTimers()
    try {
      const pending = allowed(
        { permissions: () => provider(() => new Promise(() => undefined)), logger },
        actor('1'),
        'translations.view',
        {},
      )
      await vi.advanceTimersByTimeAsync(PERMISSION_TIMEOUT_MS + 1)
      expect(await pending).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('record checks deny on any doubt', async () => {
    const registry = (answer: () => Promise<unknown>) =>
      ({ allows: answer }) as unknown as Parameters<typeof mayRecord>[0]
    expect(
      await mayRecord(
        registry(async () => true),
        'Post',
        'view',
        null,
        {},
      ),
    ).toBe(true)
    expect(
      await mayRecord(
        registry(async () => 'yes'),
        'Post',
        'view',
        null,
        {},
      ),
    ).toBe(false)
    expect(
      await mayRecord(
        registry(async () => {
          throw new Error('x')
        }),
        'Post',
        'view',
        null,
        {},
      ),
    ).toBe(false)
    vi.useFakeTimers()
    try {
      const hung = mayRecord(
        registry(() => new Promise(() => undefined)),
        'Post',
        'update',
        null,
        {},
      )
      await vi.advanceTimersByTimeAsync(PERMISSION_TIMEOUT_MS + 1)
      expect(await hung).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('query helpers', () => {
  type Call = [string, ...unknown[]]
  function fakeQuery() {
    const calls: Call[] = []
    const constraint: TranslationConstraint = {
      where(...args: unknown[]) {
        calls.push(['where', ...args])
        return constraint
      },
      whereIn(...args: unknown[]) {
        calls.push(['whereIn', ...args])
        return constraint
      },
      whereStartsWith(...args: unknown[]) {
        calls.push(['whereStartsWith', ...args])
        return constraint
      },
    }
    const query = {
      whereHas(relation: string, constrain: (q: TranslationConstraint) => void) {
        calls.push(['whereHas', relation])
        constrain(constraint)
        return 'self' as const
      },
    }
    return { calls, query }
  }

  it('builds a whereHas on the side table with bound values', () => {
    const exact = fakeQuery()
    expect(whereTranslation(exact.query, 'title', 'Bonjour', { locale: 'fr-ca' })).toBe('self')
    expect(exact.calls).toEqual([
      ['whereHas', 'translations'],
      ['where', 'field', 'title'],
      ['whereIn', 'locale', ['fr-CA', 'fr']],
      ['where', 'value', 'Bonjour'],
    ])
    const prefix = fakeQuery()
    whereTranslation(
      prefix.query,
      'title',
      { startsWith: "Bon'; --" },
      { locale: 'fr', relation: 'texts' },
    )
    expect(prefix.calls).toContainEqual(['whereStartsWith', 'value', "Bon'; --"])
    expect(prefix.calls[0]).toEqual(['whereHas', 'texts'])
  })

  it('refuses bad fields, locales, values and relations', () => {
    const { query } = fakeQuery()
    expect(
      caught(() => whereTranslation(query, 'Title', 'x', { locale: 'fr' })).issues[0]?.code,
    ).toBe('unknown_field')
    expect(
      caught(() => whereTranslation(query, 'title', 'x', { locale: '!' })).issues[0]?.code,
    ).toBe('invalid_locale')
    expect(
      caught(() =>
        whereTranslation(query, 'title', 'x'.repeat(MAX_MATCH_LENGTH + 1), { locale: 'fr' }),
      ).issues[0]?.code,
    ).toBe('too_long')
    expect(
      caught(() => whereTranslation(query, 'title', { startsWith: 3 as never }, { locale: 'fr' }))
        .issues[0]?.code,
    ).toBe('too_long')
    expect(
      caught(() => whereTranslation(query, 'title', 'x', { locale: 'fr', relation: 'a b' }))
        .issues[0]?.code,
    ).toBe('invalid_type')
  })

  it('sorts with the locale’s collation, missing values last', () => {
    const rows = [
      { t: 'zèbre' },
      { t: undefined },
      { t: 'Éclair' },
      { t: 'abricot' },
      { t: 'item 10' },
      { t: 'item 9' },
    ]
    expect(sortByTranslation(rows, 't', { locale: 'fr' }).map((r) => r.t)).toEqual([
      'abricot',
      'Éclair',
      'item 9',
      'item 10',
      'zèbre',
      undefined,
    ])
    expect(sortByTranslation(rows, 't', { locale: 'fr', direction: 'desc' })[0]?.t).toBe('zèbre')
    expect(sortByTranslation([{ t: 1 }, { t: 2 }], 't', { locale: '!!' })).toHaveLength(2)
    expect(
      caught(() => sortByTranslation(new Array(MAX_SORT + 1).fill({}), 't', { locale: 'fr' })).code,
    ).toBe('translations_validation_failed')
  })
})
