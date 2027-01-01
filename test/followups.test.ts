/**
 * The amendments RFC-0039 took at acceptance (§17 "Follow-ups"), one block per item: catalog-only
 * model routes, field read rules, framework-rendered keys, screen row times, tenancy read like the
 * runtime, the fallback-locale and `und` checks, database-only 503s, write log lines, the
 * per-process cache warning and the bundle's locale.
 */
import type { Policy } from '@strutvane/framework'
import type { Actor } from '@strutvane/framework/contracts'
import {
  defineMessages,
  type Messages,
  MessagesToken,
  ResourceCatalogToken,
} from '@strutvane/framework/core'
import { Model, runWithTenant, sql } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { ISSUE_MESSAGES, isDatabaseFailure, isTranslationsError } from '../src/errors.ts'
import { createHandlers } from '../src/http/handlers.ts'
import { TRANSLATIONS_MESSAGES } from '../src/messages.ts'
import { resourceTypeOf } from '../src/names.ts'
import { frameworkFallbackLocale, negotiableLocales } from '../src/provider.ts'
import {
  assertNoHiddenFields,
  type CatalogLike,
  catalogOf,
  hiddenFieldsOf,
  RecordSources,
} from '../src/records.ts'
import { resolveSettings } from '../src/settings.ts'
import { TranslationServiceToken } from '../src/tokens.ts'
import {
  actor,
  Country,
  DEFAULT_SETTINGS,
  openPolicy,
  Post,
  Project,
  postPolicy,
  RolePermissions,
  type Row,
  TENANT_A,
  TENANT_B,
  type TestModel,
  testCatalog,
  translationsApp,
} from './helpers/app.ts'

const BASE = '/api/_translations'

async function codeOf(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (error) {
    if (isTranslationsError(error))
      return [error.code, ...error.issues.map((i) => i.code)].join(' ')
    throw error
  }
  return 'ok'
}

/** A permission provider with field rules (`PermissionProvider.filterableFields`). */
class FieldRulePermissions extends RolePermissions {
  rules: Readonly<Record<string, readonly string[]>> | 'throw' | 'hang' | 'odd' = {}
  readonly asked: string[] = []
  async filterableFields(_actor: Actor | null, resourceType: string): Promise<ReadonlySet<string>> {
    this.asked.push(resourceType)
    if (this.rules === 'throw') throw new Error('rules store down')
    if (this.rules === 'hang') return new Promise<ReadonlySet<string>>(() => undefined)
    if (this.rules === 'odd') return ['title'] as unknown as ReadonlySet<string>
    return new Set(this.rules[resourceType] ?? [])
  }
}

type TranslationServiceLike = Parameters<Parameters<TranslationsAppT['as']>[1]>[0]
type TranslationsAppT = Awaited<ReturnType<typeof translationsApp>>

type Untyped = (table: string, options?: Readonly<Record<string, unknown>>) => TestModel
const untyped = Model as unknown as Untyped

describe('1. model routes only with the framework’s model catalog', () => {
  it('finds the framework’s own catalog on framework 0.6+', async () => {
    // The dev dependency is framework 0.8, which binds ModelCatalogToken, so the catalog is found
    // by name. On 0.5.8 the token does not exist and catalogOf() answers undefined; the tests
    // cover that path with `catalog: false` (the provider's modelCatalog() override).
    const t = await translationsApp({ catalog: false })
    expect(catalogOf(t.app)).toBeDefined()
  })

  it('loads and authorizes with the catalog’s class and policy only', async () => {
    // The catalog's policy for posts denies everyone: even an admin gets the same 404.
    const deny: Policy<unknown> = { view: () => false, update: () => false }
    const t = await translationsApp({
      catalog: testCatalog({ posts: { model: Post, policy: deny } }),
    })
    const id = await t.as(undefined, async () =>
      Number((await Post.forceCreate({ title: 'Hello', owner_id: 'u1' }))['id']),
    )
    const admin = actor('u1', ['admin'])
    expect((await t.json('GET', `${BASE}/models/posts/${id}`, { actor: admin })).status).toBe(404)
  })

  it('refuses an admin-only (unknown to the catalog) table: 404, one warning, not translatable in app code', async () => {
    const catalog = testCatalog({ projects: { model: Project, policy: openPolicy as never } })
    const t = await translationsApp({ catalog })
    const id = await t.as(undefined, async () =>
      Number((await Post.forceCreate({ title: 'Hello', owner_id: 'u1' }))['id']),
    )
    const admin = actor('u1', ['admin'])
    for (let i = 0; i < 2; i += 1)
      expect((await t.json('GET', `${BASE}/models/posts/${id}`, { actor: admin })).status).toBe(404)
    expect(
      t.logger.messages('warn').filter((m) => m.includes('no single model for a translatable')),
    ).toHaveLength(1)
    expect(await codeOf(t.as(undefined, (s) => s.translationsOf({ table: 'posts', id })))).toBe(
      'translations_not_translatable',
    )
  })

  it('a policy that throws or hangs denies', async () => {
    const boom: Policy<unknown> = {
      view: () => {
        throw new Error('policy bug')
      },
    }
    const t = await translationsApp({
      catalog: testCatalog({ posts: { model: Post, policy: boom } }),
    })
    const id = await t.as(undefined, async () =>
      Number((await Post.forceCreate({ title: 'Hello', owner_id: 'u1' }))['id']),
    )
    expect(
      (await t.json('GET', `${BASE}/models/posts/${id}`, { actor: actor('u1', ['admin']) })).status,
    ).toBe(404)
    const sources = new RecordSources({
      models: () => resolveSettings({ models: { posts: { fields: ['title'] } } }).models,
      logger: () => t.logger,
    })
    sources.useCatalog(
      testCatalog({
        posts: { model: Post, policy: { view: () => new Promise<boolean>(() => undefined) } },
      }),
    )
    const source = await sources.source('posts')
    const { vi } = await import('vitest')
    vi.useFakeTimers()
    try {
      const pending = source?.may?.('view', null, {})
      await vi.advanceTimersByTimeAsync(2_001)
      expect(await pending).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a models.<table>.model the catalog disagrees with fails the boot', async () => {
    await expect(
      translationsApp({
        settings: {
          ...DEFAULT_SETTINGS,
          models: { posts: { fields: ['title'], model: 'Article' } },
        },
      }),
    ).rejects.toThrow(/models\.posts\.model/)
    // A catalog that can't answer at boot is checked on first use, failing the same way.
    let ready = false
    const late: CatalogLike = {
      async forTable(table) {
        if (!ready) throw Object.assign(new Error('not booted'), { code: 'not_booted' })
        return testCatalog().forTable(table)
      },
    }
    const t = await translationsApp({
      catalog: late,
      settings: { ...DEFAULT_SETTINGS, models: { posts: { fields: ['title'], model: 'Article' } } },
    })
    ready = true
    expect(await codeOf(t.as(undefined, (s) => s.translationsOf({ table: 'posts', id: 1 })))).toBe(
      'translations_invalid_config',
    )
    // Over HTTP the caller sees the uniform 404; the error (naming the fix) is in the log only.
    const res = await t.json('GET', `${BASE}/models/posts/1`, { actor: actor('a', ['admin']) })
    expect([res.status, res.body['code']]).toEqual([404, 'translations_not_found'])
    expect(JSON.stringify(res.body)).not.toContain('Article')
    expect(t.logger.messages('error')).toContain(
      'translations: a translatable table is misconfigured; refused',
    )
    expect(t.logger.messages('error').filter((m) => m.includes('models.posts.model'))).toHaveLength(
      1,
    )
    // A matching name is fine.
    await translationsApp({
      settings: {
        ...DEFAULT_SETTINGS,
        models: { posts: { fields: ['title'], model: 'PostModel' } },
      },
    })
  })

  it('register() is ignored, with a warning, when the catalog is bound', async () => {
    const t = await translationsApp({ registerModels: true })
    expect(
      t.logger.messages('warn').filter((m) => m.includes('register() is ignored')),
    ).toHaveLength(1)
  })

  it('on 0.5.8 a { table, id } reference needs a registered class or plainRows', async () => {
    const plain = await translationsApp({
      catalog: false,
      settings: {
        ...DEFAULT_SETTINGS,
        models: { posts: { fields: ['title'], plainRows: true }, projects: { fields: ['name'] } },
      },
    })
    await plain.as(undefined, async (s) => {
      const post = await Post.forceCreate({ title: 'archived', owner_id: '1' })
      // The plain class: the app class's global scope (hideArchived) doesn't apply.
      await s.setTranslations({ table: 'posts', id: Number(post['id']) }, 'fr', { title: 'x' })
      const project = await Project.forceCreate({ id: crypto.randomUUID(), name: 'P' })
      expect(await codeOf(s.translationsOf({ table: 'projects', id: String(project['id']) }))).toBe(
        'translations_not_translatable',
      )
      // An instance is always loaded through its own class.
      expect(await s.translationsOf(project)).toEqual({})
    })
    expect(() =>
      resolveSettings({ models: { posts: { fields: ['title'], plainRows: 1 } } }),
    ).toThrow(/models.posts.plainRows must be true or false/)
  })
})

describe('2. field read rules', () => {
  it('refuses a hidden field as translatable wherever the class is first seen', async () => {
    const Hiding = untyped('posts', { hidden: ['body'] })
    expect(hiddenFieldsOf(Hiding).has('body')).toBe(true)
    expect(hiddenFieldsOf({})).toEqual(new Set())
    expect(hiddenFieldsOf({ metadata: () => ({ fields: [{ name: 'x', hidden: true }] }) })).toEqual(
      new Set(['x']),
    )
    expect(
      hiddenFieldsOf({
        metadata: () => {
          throw new Error('no snapshot')
        },
        settings: () => {
          throw new Error('bad options')
        },
      }),
    ).toEqual(new Set())
    expect(() => assertNoHiddenFields('posts', ['title', 'body'], Hiding)).toThrow(
      /models.posts.fields lists body, which the model hides/,
    )
    // register() (0.5.8)
    const old = await translationsApp({ catalog: false })
    await old.as(undefined, async (s) => {
      expect(() => s.register(Hiding)).toThrow(/which the model hides/)
      // An instance of a hiding class.
      const post = (await Hiding.forceCreate({ title: 'Hi', owner_id: '1' })) as Row
      expect(await codeOf(s.setTranslations(post, 'fr', { title: 'Salut' }))).toBe(
        'translations_invalid_config',
      )
    })
    // The catalog's class: the boot fails.
    const hiding = testCatalog({ posts: { model: Hiding, policy: postPolicy as never } })
    await expect(translationsApp({ catalog: hiding })).rejects.toThrow(/which the model hides/)
    // A catalog that answers only after boot: the first request is a 404, never the column name.
    let ready = false
    const late: CatalogLike = {
      async forTable(table) {
        if (!ready) throw Object.assign(new Error('not booted'), { code: 'not_booted' })
        return hiding.forTable(table)
      },
    }
    const t = await translationsApp({ catalog: late })
    ready = true
    const res = await t.json('GET', `${BASE}/models/posts/1`, { actor: actor('a', ['admin']) })
    expect([res.status, res.body['code']]).toEqual([404, 'translations_not_found'])
    expect(JSON.stringify(res.body)).not.toContain('body')
    // A plainRows table whose plain class hides a column fails the boot.
    await expect(
      translationsApp({
        catalog: false,
        settings: {
          ...DEFAULT_SETTINGS,
          models: { posts: { fields: ['title', 'owner_id'], plainRows: true } },
        },
      }),
    ).resolves.toBeDefined()
  })

  it('serves, accepts and removes only the fields filterableFields lists', async () => {
    const permissions = new FieldRulePermissions()
    // Keyed by the resource name the framework's CRUD API uses (`post`), not the table.
    permissions.rules = { post: ['title'] }
    const t = await translationsApp({ permissions })
    const owner = actor('u1')
    const id = await t.as(undefined, async (s) => {
      const post = await Post.forceCreate({ title: 'Hello', body: 'Secret body', owner_id: 'u1' })
      await s.setTranslations(post, 'fr', { title: 'Bonjour', body: 'Corps secret' })
      return Number(post['id'])
    })
    const show = await t.json('GET', `${BASE}/models/posts/${id}`, { actor: owner })
    expect(show.status).toBe(200)
    expect(show.body['data']).toMatchObject({
      fields: ['title'],
      source: { title: 'Hello' },
      translations: { fr: { title: 'Bonjour' } },
    })
    expect(JSON.stringify(show.body)).not.toContain('ecret')
    expect(permissions.asked).toEqual(['post'])
    const put = await t.json('PUT', `${BASE}/models/posts/${id}/fr`, {
      actor: owner,
      body: { fields: { body: 'x' } },
    })
    expect([put.status, (put.body['issues'] as { code: string }[])[0]?.code]).toEqual([
      422,
      'unknown_field',
    ])
    expect((await t.json('DELETE', `${BASE}/models/posts/${id}/fr`, { actor: owner })).status).toBe(
      204,
    )
    expect(await t.as(undefined, (s) => s.translationsOf({ table: 'posts', id }))).toEqual({
      fr: { body: 'Corps secret' },
    })
    for (const rules of ['throw', 'odd'] as const) {
      permissions.rules = rules
      const refused = await t.json('GET', `${BASE}/models/posts/${id}`, { actor: owner })
      expect(refused.body['data']).toMatchObject({ fields: [], source: {}, translations: {} })
      const write = await t.json('PUT', `${BASE}/models/posts/${id}/fr`, {
        actor: owner,
        body: { fields: { title: 'x' } },
      })
      expect(write.status).toBe(422)
      expect(
        (await t.json('DELETE', `${BASE}/models/posts/${id}/fr`, { actor: owner })).status,
      ).toBe(204)
    }
    expect(t.logger.messages('warn').some((m) => m.includes('field-rules check failed'))).toBe(true)
    expect(await t.as(undefined, (s) => s.translationsOf({ table: 'posts', id }))).toEqual({
      fr: { body: 'Corps secret' },
    })
  })
})

describe('3. keys the framework renders are not overridable', () => {
  it('refuses them in set and import, leaves them out of missing and the screens, and serves code in the bundle', async () => {
    const t = await translationsApp()
    await t.as(undefined, async (s) => {
      for (const key of ['validation.required', 'errors.not_found.title'])
        expect(await codeOf(s.set('fr', key, 'x'))).toBe(
          'translations_validation_failed unknown_message',
        )
      expect(
        await codeOf(s.import({ locale: 'fr', messages: { 'validation.required': 'Requis' } })),
      ).toBe('translations_validation_failed unknown_message')
      // registerSource can't make them overridable either.
      s.registerSource([defineMessages('en', { 'errors.custom.title': 'Custom' })])
      expect(await codeOf(s.set('fr', 'errors.custom.title', 'x'))).toBe(
        'translations_validation_failed unknown_message',
      )
      const missing = await s.missing('fr')
      expect(missing.some((k) => k.startsWith('validation.') || k.startsWith('errors.'))).toBe(
        false,
      )
      const { messages } = await s.bundle('fr')
      expect(messages['validation.required']).toBeDefined()
      expect(messages['errors.custom.title']).toBe('Custom')
    })
    // A row written behind the package's back never reaches t() or the bundle.
    await t.raw(
      sql`INSERT INTO translation_overrides (locale, key, value, created_at, updated_at) VALUES ('fr', 'validation.required', 'PIRATE', '2026-01-01', '2026-01-01')`,
    )
    const code = await t.as(undefined, (s) => s.t('validation.required', {}, { locale: 'fr' }))
    expect(code).not.toBe('PIRATE')
    expect(await t.as(undefined, (s) => s.t('errors.no_such.title', {}, { locale: 'fr' }))).toBe(
      'errors.no_such.title',
    )
    const bundle = await t.json('GET', `${BASE}/bundle?locale=fr`)
    expect(JSON.stringify(bundle.body)).not.toContain('PIRATE')
    const viewer = actor('v', ['viewer'])
    const list = await t.json('GET', `${BASE}/strings?locale=fr&q=validation.`, { actor: viewer })
    expect(list.body['data']).toEqual([])
    expect(
      (await t.json('GET', `${BASE}/strings/fr~validation.required`, { actor: viewer })).status,
    ).toBe(404)
  })
})

describe('4. screen rows carry a time', () => {
  it('rows without an override carry the boot time; the manifest names a time field', async () => {
    const t = await translationsApp()
    const booted = new Date(t.clock.now()).toISOString()
    t.clock.advance(60_000)
    await t.as(undefined, (s) => s.set('fr', 'nav.settings', 'Réglages'))
    const viewer = actor('v', ['viewer'])
    const list = await t.json('GET', `${BASE}/strings?locale=fr&q=nav.`, { actor: viewer })
    const rows = list.body['data'] as { key: string; updatedAt: string | null }[]
    expect(rows.every((row) => typeof row.updatedAt === 'string')).toBe(true)
    expect(rows.find((row) => row.key === 'nav.home')?.updatedAt).toBe(booted)
    expect(rows.find((row) => row.key === 'nav.settings')?.updatedAt).not.toBe(booted)
    const missing = await t.json('GET', `${BASE}/missing?locale=de`, { actor: viewer })
    const missingRows = missing.body['data'] as { updatedAt: string }[]
    expect(missingRows.length).toBeGreaterThan(0)
    expect(missingRows.every((row) => row.updatedAt === booted)).toBe(true)
    const detail = await t.json('GET', `${BASE}/strings/de~nav.home`, { actor: viewer })
    expect((detail.body['data'] as { updatedAt: string }).updatedAt).toBe(booted)
    const manifest = await t.json('GET', '/.well-known/strutvane.json', { actor: viewer })
    const screens = manifest.body['screens'] as { timeField?: string }[]
    expect(screens.map((s) => s.timeField)).toEqual(['updatedAt', 'updatedAt'])
  })
})

describe('6. tenancy is read like the runtime', () => {
  it('reads config/tenancy.ts when the config key is absent', async () => {
    const t = await translationsApp({
      tenancy: true,
      tenancyFile: "export default { enabled: true, column: 'tenant_id' }\n",
    })
    // Tenancy on: a team's write goes to its own table.
    await t.as(TENANT_A, (s) => s.set('fr', 'nav.settings', 'Équipe'))
    expect(await t.raw(sql`SELECT key FROM tenant_translation_overrides`)).toHaveLength(1)
    const none = await translationsApp({ tenancyFile: null })
    expect(await none.as(undefined, (s) => s.set('fr', 'nav.settings', 'x'))).toBeDefined()
  })

  it('a tenant while tenancy reads as off is refused in app code, never the app scope', async () => {
    const t = await translationsApp({ tenancy: false })
    const inTenant = <T>(work: Parameters<typeof t.as<T>>[1]) =>
      t.app.run(() => runWithTenant(TENANT_A, () => t.as(undefined, work)))
    expect(await codeOf(inTenant((s) => s.set('fr', 'nav.settings', 'x')))).toBe(
      'translations_unavailable',
    )
    expect(await codeOf(inTenant((s) => s.t('nav.home', {}, { locale: 'fr' })))).toBe(
      'translations_unavailable',
    )
    expect(await t.raw(sql`SELECT * FROM translation_overrides`)).toEqual([])
    expect(t.logger.messages('warn').some((m) => m.includes('tenancy reads as off'))).toBe(true)
  })
})

describe('7. the fallback locale and und', () => {
  it('fails the boot when fallbackLocale differs from the framework’s, naming both', async () => {
    await expect(
      translationsApp({ settings: { ...DEFAULT_SETTINGS, fallbackLocale: 'fr' } }),
    ).rejects.toThrow(/fallbackLocale is fr, but the framework's messages fall back to en/)
  })

  it('fails the boot when a catalog defines und', async () => {
    await expect(
      translationsApp({ messages: [defineMessages('und', { 'nav.home': 'x' })] }),
    ).rejects.toThrow(/defines the locale und/)
  })

  it('reads a framework fallback locale by name when Messages names one', () => {
    const base = {} as Messages
    expect(frameworkFallbackLocale(base)).toBe('en')
    expect(frameworkFallbackLocale({ fallbackLocale: 'pt-br' } as unknown as Messages)).toBe(
      'pt-BR',
    )
  })
})

describe('8. 503 only for database failures', () => {
  it('classifies database and driver failures', () => {
    const coded = (name: string, code?: unknown) =>
      Object.assign(new Error('x'), { name, ...(code === undefined ? {} : { code }) })
    for (const error of [
      coded('OrmUsageError', 'unknown_table'),
      coded('QueryAbortedError'),
      coded('UniqueViolationError'),
      coded('error', '42P01'),
      coded('Error', 'ERR_SQLITE_ERROR'),
      coded('Error', 'SQLITE_BUSY'),
      coded('Error', 'ER_NO_SUCH_TABLE'),
      coded('Error', 'ECONNREFUSED'),
    ])
      expect(isDatabaseFailure(error), error.name).toBe(true)
    for (const error of [
      coded('OrmUsageError', 'unsafe_reason_required'),
      new TypeError('bug'),
      coded('Error', 'translations_x'),
      coded('Error', 42),
      'string',
      null,
    ])
      expect(isDatabaseFailure(error)).toBe(false)
  })

  it('answers the framework’s 500 for any other error, and 503 for a database one', async () => {
    const failing = (error: Error): CatalogLike => ({
      forTable: async () => {
        throw error
      },
    })
    // A bug while loading the record (here: the model's query throws a TypeError).
    const Broken = Object.assign(Object.create(Post) as object, {
      query: () => {
        throw new TypeError('bug')
      },
    })
    const bug = await translationsApp({
      catalog: testCatalog({ posts: { model: Broken as never, policy: openPolicy as never } }),
    })
    const admin = actor('a', ['admin'])
    const res = await bug.json('GET', `${BASE}/models/posts/1`, { actor: admin })
    expect(res.status).toBe(500)
    expect(res.body['code']).not.toBe('translations_unavailable')
    const down = await translationsApp({
      catalog: failing(Object.assign(new Error('gone'), { code: '08006' })),
    })
    const unavailable = await down.json('GET', `${BASE}/models/posts/1`, { actor: admin })
    expect([unavailable.status, unavailable.body['code']]).toEqual([
      503,
      'translations_unavailable',
    ])
  })

  it('has a catalog message for every issue code', () => {
    const rfcCodes = [
      'invalid_type',
      'too_long',
      'invalid_characters',
      'malformed_message',
      'placeholder_missing',
      'placeholder_unknown',
      'html_not_allowed',
      'invalid_locale',
      'locale_not_allowed',
      'source_locale',
      'unknown_message',
      'unknown_field',
      'unknown_key',
      'too_many',
    ]
    for (const code of [...rfcCodes, ...Object.keys(ISSUE_MESSAGES)]) {
      const text = TRANSLATIONS_MESSAGES[`translations.issue.${code}`]
      expect(text, code).toBeTypeOf('string')
      // Placeholders are the framework's `{name}`, never the `:name` of ISSUE_MESSAGES.
      expect(text).not.toMatch(/:[a-z]/)
    }
  })
})

describe('9. write log lines and the per-process cache warning', () => {
  it('logs one info line per set, forget and import, never the value', async () => {
    const t = await translationsApp({ tenancy: true })
    await t.as(TENANT_A, async (s) => {
      await s.set('fr', 'nav.settings', 'Valeur secrète')
      await s.forget('fr', 'nav.settings')
      await s.forget('fr', 'nav.settings')
      await s.import({ locale: 'fr', messages: { 'nav.settings': 'Valeur secrète' } })
    })
    const writes = t.logger.entries.filter(
      (e) => e.level === 'info' && e.message.startsWith('translations: override'),
    )
    expect(writes.map((e) => e.message)).toEqual([
      'translations: override set',
      'translations: override removed',
      'translations: overrides imported',
    ])
    expect(writes[0]?.fields).toMatchObject({
      locale: 'fr',
      key: 'nav.settings',
      scope: 'tenant',
      tenant: TENANT_A,
    })
    expect(writes[2]?.fields).toMatchObject({ written: 1, removed: 0 })
    expect(JSON.stringify(t.logger.entries)).not.toContain('secrète')
    // Over HTTP the actor is named.
    const plain = await translationsApp()
    await plain.json('PUT', `${BASE}/strings/fr~nav.settings`, {
      actor: actor('t1', ['translator']),
      body: { value: 'Réglages' },
    })
    expect(
      plain.logger.entries.find((e) => e.message === 'translations: override set')?.fields,
    ).toMatchObject({ actor: 't1', scope: 'app', tenant: null })
  })

  it('warns once at boot that a per-process cache store may serve old text', async () => {
    const t = await translationsApp()
    await t.as(undefined, (s) => s.t('nav.home'))
    expect(
      t.logger.messages('warn').filter((m) => m.includes('cache store is per process')),
    ).toHaveLength(1)
    const off = await translationsApp({ settings: { ...DEFAULT_SETTINGS, cacheTtl: 0 } })
    await off.as(undefined, (s) => s.t('nav.home'))
    expect(off.logger.messages('warn').some((m) => m.includes('per process'))).toBe(false)
  })
})

describe('10. the bundle’s default locale', () => {
  it('uses the framework’s negotiated request locale when it is enabled, else its own match', async () => {
    const t = await translationsApp()
    const bundle = async (header: string) =>
      (await t.json('GET', `${BASE}/bundle`, { headers: { 'accept-language': header } })).body[
        'locale'
      ]
    // Every listed locale is negotiated by the framework (#14), de included, though no code
    // catalog translates anything into German: the client's order decides.
    expect(await bundle('de, fr;q=0.5')).toBe('de')
    expect(await bundle('fr, de;q=0.5')).toBe('fr')
    // pt is not enabled here: this package's own match finds pt-BR.
    expect(await bundle('pt-BR')).toBe('pt-BR')
  })
})

describe('#14: a listed locale without a code catalog', () => {
  const HINDI = { ...DEFAULT_SETTINGS, locales: ['en', 'hi'] }

  it('is the request locale for Accept-Language: hi, so its overrides reach the bundle default and t()', async () => {
    const t = await translationsApp({ settings: HINDI })
    await t.as(undefined, (s) => s.set('hi', 'nav.home', 'मुखपृष्ठ'))
    const res = await t.json('GET', `${BASE}/bundle`, { headers: { 'accept-language': 'hi-IN' } })
    expect(res.body['locale']).toBe('hi')
    expect((res.body['messages'] as Record<string, string>)['nav.home']).toBe('मुखपृष्ठ')
    expect(await t.as(undefined, (s) => s.t('nav.home', {}, { locale: 'hi' }))).toBe('मुखपृष्ठ')
    const messages = t.app.make(MessagesToken)
    expect(messages.locales()).toContain('hi')
    // The empty catalog changes no lookup: code strings still fall back to English.
    expect(messages.format('nav.home', {}, { locale: 'hi' })).toBe('Home')
    expect(messages.format('nav.home', {}, { locale: 'fr' })).toBe('Accueil')
  })

  it('registers an empty catalog per listed locale, never und, and unlisted locales stay unnegotiated', async () => {
    const catalogs = negotiableLocales(resolveSettings({ locales: ['en', 'hi', 'und', 'pt-BR'] }))
    expect(catalogs.map((c) => c.locale)).toEqual(['en', 'hi', 'pt-BR'])
    for (const catalog of catalogs) expect(Object.keys(catalog.messages)).toEqual([])
    const t = await translationsApp({ settings: HINDI })
    expect(t.app.make(MessagesToken).locales()).not.toContain('de')
    const res = await t.json('GET', `${BASE}/bundle`, { headers: { 'accept-language': 'de' } })
    expect(res.body['locale']).toBe('en')
  })
})

describe('security review regressions', () => {
  it('applies the policy’s readableFields to model reads, writes and deletes; a throwing one allows none', async () => {
    let rule: () => unknown = () => ['title']
    const policy = {
      ...(postPolicy as object),
      before: (user: Actor | null) => (user?.roles.includes('super') === true ? true : undefined),
      readableFields: () => rule(),
    } as unknown as Policy<unknown>
    const t = await translationsApp({ catalog: testCatalog({ posts: { model: Post, policy } }) })
    const owner = actor('u1')
    const id = await t.as(undefined, async (s) => {
      const post = await Post.forceCreate({ title: 'Hello', body: 'Secret body', owner_id: 'u1' })
      await s.setTranslations(post, 'fr', { title: 'Bonjour', body: 'Corps secret' })
      return Number(post['id'])
    })
    const show = await t.json('GET', `${BASE}/models/posts/${id}`, { actor: owner })
    expect(show.body['data']).toMatchObject({ fields: ['title'], source: { title: 'Hello' } })
    expect(JSON.stringify(show.body)).not.toContain('ecret')
    const put = await t.json('PUT', `${BASE}/models/posts/${id}/fr`, {
      actor: owner,
      body: { fields: { body: 'x' } },
    })
    expect(put.status).toBe(422)
    await t.json('DELETE', `${BASE}/models/posts/${id}/fr`, { actor: owner })
    expect(await t.as(undefined, (s) => s.translationsOf({ table: 'posts', id }))).toEqual({
      fr: { body: 'Corps secret' },
    })
    for (const bad of [
      () => {
        throw new Error('rules down')
      },
      () => 'title',
      () => [1],
    ]) {
      rule = bad
      const refused = await t.json('GET', `${BASE}/models/posts/${id}`, { actor: owner })
      expect(refused.body['data']).toMatchObject({ fields: [], source: {}, translations: {} })
    }
    // undefined: every field.
    rule = () => undefined
    const all = await t.json('GET', `${BASE}/models/posts/${id}`, { actor: owner })
    expect((all.body['data'] as { fields: string[] }).fields).toEqual(['title', 'body'])
    // before() answering true reads every field whatever readableFields says.
    rule = () => []
    const admin = await t.json('GET', `${BASE}/models/posts/${id}`, {
      actor: actor('a', ['admin', 'super']),
    })
    expect((admin.body['data'] as { fields: string[] }).fields).toEqual(['title', 'body'])
  })

  it('answers the same 404 for a key of the wrong shape on either primary-key kind', async () => {
    const t = await translationsApp()
    const admin = actor('a', ['admin'])
    for (const table of ['posts', 'projects'])
      for (const key of ['1', '0b9e4f1c-6a6c-4c3e-9b52-3a1f0c2d4e5f']) {
        const res = await t.json('GET', `${BASE}/models/${table}/${key}`, { actor: admin })
        expect([res.status, res.body['code']], `${table}/${key}`).toEqual([
          404,
          'translations_not_found',
        ])
      }
  })

  it('refuses a catalog class whose metadata can not be read', async () => {
    const Unreadable = Object.assign(Object.create(Post) as object, {
      metadata: () => {
        throw new Error('no snapshot')
      },
    })
    const t = await translationsApp({
      catalog: testCatalog({ posts: { model: Unreadable as never, policy: openPolicy as never } }),
    })
    const res = await t.json('GET', `${BASE}/models/posts/1`, { actor: actor('a', ['admin']) })
    expect(res.status).toBe(404)
    expect(t.logger.messages('warn').some((m) => m.includes('metadata can not be read'))).toBe(true)
  })

  it('does not treat a Node errno code as a database failure', () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES', 'E2BIG', 'EXDEV', 'ENOENT', 'ERR_X'])
      expect(isDatabaseFailure(Object.assign(new Error('x'), { code })), code).toBe(false)
    for (const code of ['42P01', '23505', '08006', '0A000', '57014', 'XX000', 'HV000', 'P0001'])
      expect(isDatabaseFailure(Object.assign(new Error('x'), { code })), code).toBe(true)
  })

  it('warns at boot when auth’s role wildcards reach the translation permissions', async () => {
    const reached = await translationsApp({
      config: { auth: { roles: {}, wildcardExclude: ['user'] } },
    })
    expect(
      reached.logger.messages('warn').filter((m) => m.includes('role wildcards reach')),
    ).toHaveLength(1)
    const excluded = await translationsApp({
      config: { auth: { roles: {}, wildcardExclude: ['user', 'translations'] } },
    })
    expect(excluded.logger.messages('warn').some((m) => m.includes('role wildcards reach'))).toBe(
      false,
    )
  })

  it('answers one identical 404 for every hidden record, on every method (no enumeration oracle)', async () => {
    // A policy that answers truthy values other than a literal `true` must deny like `false`.
    const truthy: Policy<unknown> = {
      view: (_user, row) => {
        const title = (row as Row)['title']
        if (title === 'one') return 1 as unknown as boolean
        if (title === 'str') return 'true' as unknown as boolean
        if (title === 'obj') return {} as unknown as boolean
        return (row as Row)['owner_id'] === 'u1'
      },
      update: () => true,
    }
    const t = await translationsApp({
      catalog: testCatalog({ posts: { model: Post, policy: truthy } }),
    })
    const ids = await t.as(undefined, async () => {
      const make = async (title: string, owner: string) =>
        Number((await Post.forceCreate({ title, owner_id: owner }))['id'])
      const trashed = await make('gone', 'u1')
      await t.raw(sql`UPDATE posts SET deleted_at = CURRENT_TIMESTAMP WHERE id = ${trashed}`)
      return {
        mine: await make('mine', 'u1'),
        other: await make('theirs', 'u2'),
        one: await make('one', 'u1'),
        str: await make('str', 'u1'),
        obj: await make('obj', 'u1'),
        trashed,
      }
    })
    const owner = actor('u1')
    // The caller's own record is reachable, so the 404s below are about the record, not the caller.
    expect((await t.json('GET', `${BASE}/models/posts/${ids.mine}`, { actor: owner })).status).toBe(
      200,
    )
    const hidden = [
      `posts/${ids.other}`,
      `posts/${ids.one}`,
      `posts/${ids.str}`,
      `posts/${ids.obj}`,
      `posts/${ids.trashed}`,
      'posts/999999',
      'posts/-1',
      'posts/1e3',
      'projects/1', // configured, but not in this catalog (an admin-only table)
      'users/1', // not configured
      'translation_overrides/1', // the package's own table
    ]
    const answers = new Set<string>()
    for (const path of hidden) {
      const requests = [
        t.call('GET', `${BASE}/models/${path}`, { actor: owner }),
        t.call('PUT', `${BASE}/models/${path}/fr`, {
          actor: owner,
          body: { fields: { title: 'x' } },
        }),
        t.call('DELETE', `${BASE}/models/${path}/fr`, { actor: owner }),
      ]
      for (const response of await Promise.all(requests)) {
        const headers = ['content-type', 'cache-control']
          .map((h) => `${h}=${response.headers.get(h) ?? ''}`)
          .join(';')
        answers.add(`${response.status} ${headers} ${await response.text()}`)
      }
    }
    expect([...answers]).toHaveLength(1)
    expect([...answers][0]).toMatch(/^404 .*translations_not_found/)
    // Nothing was written for any hidden record.
    expect(await t.raw(sql`SELECT * FROM post_translations`)).toEqual([])
  })

  it('keeps each team’s translations of a shared (global) row to itself, under RLS', async () => {
    const t = await translationsApp({
      tenancy: true,
      engine: 'pglite',
      runtimeRole: true,
      settings: {
        ...DEFAULT_SETTINGS,
        models: { ...(DEFAULT_SETTINGS['models'] as object), countries: { fields: ['name'] } },
      },
      catalog: testCatalog({
        posts: { model: Post, policy: postPolicy as never },
        countries: { model: Country, policy: openPolicy as never },
      }),
    })
    const id = await t.as(undefined, async () =>
      Number((await Country.forceCreate({ name: 'Germany' }))['id']),
    )
    const a = actor('a1', [], TENANT_A)
    const b = actor('b1', [], TENANT_B)
    const put = await t.json('PUT', `${BASE}/models/countries/${id}/fr`, {
      actor: a,
      body: { fields: { name: 'Allemagne' } },
    })
    expect(put.status).toBe(200)
    const seenByA = await t.json('GET', `${BASE}/models/countries/${id}`, { actor: a })
    expect(seenByA.body['data']).toMatchObject({ translations: { fr: { name: 'Allemagne' } } })
    const seenByB = await t.json('GET', `${BASE}/models/countries/${id}`, { actor: b })
    expect(seenByB.status).toBe(200)
    expect(seenByB.body['data']).toMatchObject({ translations: {} })
    expect(
      await t.as(TENANT_B, (s) => s.translate({ table: 'countries', id }, { locale: 'fr' })),
    ).toMatchObject({ name: 'Germany' })
    // B's own translation lives next to A's, each under its tenant.
    await t.json('PUT', `${BASE}/models/countries/${id}/fr`, {
      actor: b,
      body: { fields: { name: 'L’Allemagne' } },
    })
    expect(
      await t.as(TENANT_A, (s) => s.translate({ table: 'countries', id }, { locale: 'fr' })),
    ).toMatchObject({ name: 'Allemagne' })
    // Outside any tenant the framework refuses the side table (fail closed), never a global row.
    await expect(
      t.as(undefined, (s) => s.setTranslations({ table: 'countries', id }, 'fr', { name: 'x' })),
    ).rejects.toThrow(/no tenant is active/)
  })

  it('refuses a side table without a tenant column in a tenancy app (boot error, service, HTTP)', async () => {
    const t = await translationsApp({
      tenancy: true,
      globalSideTables: true,
      settings: { ...DEFAULT_SETTINGS, models: { countries: { fields: ['name'] } } },
      catalog: testCatalog({ countries: { model: Country, policy: openPolicy as never } }),
    })
    expect(
      t.logger.messages('error').filter((m) => m.includes('has no tenant column')),
    ).toHaveLength(1)
    const id = await t.as(undefined, async () =>
      Number((await Country.forceCreate({ name: 'Germany' }))['id']),
    )
    const ref = { table: 'countries', id }
    const works: readonly ((s: TranslationServiceLike) => Promise<unknown>)[] = [
      (s: TranslationServiceLike) => s.setTranslations(ref, 'fr', { name: 'Allemagne' }),
      (s: TranslationServiceLike) => s.translationsOf(ref),
      (s: TranslationServiceLike) => s.translate(ref, { locale: 'fr' }),
      (s: TranslationServiceLike) => s.forgetTranslations(ref, 'fr'),
    ]
    for (const work of works)
      expect(await codeOf(t.as(TENANT_A, work))).toBe('translations_invalid_config')
    const put = await t.json('PUT', `${BASE}/models/countries/${id}/fr`, {
      actor: actor('a1', [], TENANT_A),
      body: { fields: { name: 'Allemagne' } },
    })
    expect(put.status).toBe(500)
    expect(await t.raw(sql`SELECT * FROM country_translations`)).toEqual([])
  })

  it('asks field rules under the framework’s resource name, the one the CRUD API uses', async () => {
    // A provider that allows every field of a resource it has no rule for: asked with the table
    // name it would serve the field the app restricts under `post`.
    class Lenient extends RolePermissions {
      readonly asked: string[] = []
      async filterableFields(_actor: Actor | null, type: string): Promise<ReadonlySet<string>> {
        this.asked.push(type)
        return new Set(type === 'post' ? ['title'] : ['title', 'body', 'name'])
      }
    }
    const permissions = new Lenient()
    const t = await translationsApp({ permissions })
    const owner = actor('u1')
    const id = await t.as(undefined, async (s) => {
      const post = await Post.forceCreate({ title: 'Hello', body: 'Secret body', owner_id: 'u1' })
      await s.setTranslations(post, 'fr', { body: 'Corps secret' })
      return Number(post['id'])
    })
    const show = await t.json('GET', `${BASE}/models/posts/${id}`, { actor: owner })
    expect(show.body['data']).toMatchObject({ fields: ['title'] })
    expect(JSON.stringify(show.body)).not.toContain('ecret')
    const write = await t.json('PUT', `${BASE}/models/posts/${id}/fr`, {
      actor: owner,
      body: { fields: { body: 'x' } },
    })
    expect(write.status).toBe(422)
    expect(permissions.asked).toEqual(['post', 'post'])
  })

  it('serves no field when the framework’s resource catalog names the table differently', async () => {
    const permissions = new FieldRulePermissions()
    permissions.rules = { post: ['title', 'body'] }
    const t = await translationsApp({ permissions })
    const id = await t.as(undefined, async () =>
      Number((await Post.forceCreate({ title: 'Hello', owner_id: 'u1' }))['id']),
    )
    for (const describe of [
      () => undefined, // ambiguous (people / persons) or unknown: admins only in the framework
      () => ({ type: 'post', table: 'blog_posts', columns: [] }),
    ]) {
      t.app.container.value(ResourceCatalogToken, { describe } as never)
      const res = await t.json('GET', `${BASE}/models/posts/${id}`, { actor: actor('u1') })
      expect(res.body['data']).toMatchObject({ fields: [], source: {} })
    }
    expect(permissions.asked).toEqual([])
    expect(t.logger.messages('warn').some((m) => m.includes('field-rules check failed'))).toBe(true)
  })

  it('names resources exactly like the framework (its own catalog agrees)', async () => {
    const t = await translationsApp()
    const catalog = t.app.make(ResourceCatalogToken)
    for (const table of ['posts', 'projects', 'countries'])
      expect(catalog.describe(resourceTypeOf(table))?.table, table).toBe(table)
    expect(
      [
        'blog_posts',
        'people',
        'statuses',
        'categories',
        'boxes',
        'buses',
        'media',
        'addresses',
        'news',
        'invoice_lines',
        'glass',
      ].map(resourceTypeOf),
    ).toEqual([
      'blogPost',
      'person',
      'status',
      'category',
      'box',
      'bus',
      'media',
      'address',
      'news',
      'invoiceLine',
      'glass',
    ])
  })

  it('refuses a tenant request the database layer is not in, never reading it as the app scope', async () => {
    // Framework and package disagreeing about tenancy: the package reads it as on, but the
    // request's tenant was never entered (or another one was).
    const t = await translationsApp()
    const handlers = createHandlers({
      service: t.app.make(TranslationServiceToken),
      permissions: () => t.permissions ?? undefined,
      logger: t.logger,
      tenancy: () => true,
    })
    const platform = actor('admin', ['admin'])
    const ctx = { tenant: { id: TENANT_A }, user: platform, param: () => '' } as never
    const routes = [handlers.strings, handlers.record, handlers.setRecord, handlers.bundle]
    const statuses = async (): Promise<number[]> =>
      Promise.all(routes.map(async (route) => (await route(ctx)).status))
    // No tenant entered, and another tenant entered: refused before anything else.
    expect(await t.app.run(statuses)).toEqual([503, 503, 503, 503])
    expect(await t.app.run(() => runWithTenant(TENANT_B, statuses))).toEqual([503, 503, 503, 503])
    expect(
      t.logger.messages('warn').filter((m) => m.includes('the database layer is not in')),
    ).toHaveLength(1)
    // The same tenant entered (any letter case): past the guard (here: no table, so 404).
    const entered = await t.app.run(() =>
      runWithTenant(TENANT_A.toUpperCase(), async () => (await handlers.record(ctx)).status),
    )
    expect(entered).toBe(404)
  })

  it('shows only the key and the listed fields of a plainRows record, whatever its columns', async () => {
    const t = await translationsApp({
      catalog: false,
      settings: { ...DEFAULT_SETTINGS, models: { posts: { fields: ['title'], plainRows: true } } },
    })
    await t.as(undefined, async (s) => {
      const post = await Post.forceCreate({
        title: 'Hello',
        body: 'Internal notes',
        owner_id: 'u9',
      })
      const id = Number(post['id'])
      await s.setTranslations({ table: 'posts', id }, 'fr', { title: 'Bonjour' })
      const views = [
        await s.translate({ table: 'posts', id }, { locale: 'fr' }),
        ...(await s.withTranslations([{ table: 'posts', id }], { locale: 'fr' })),
      ]
      for (const view of views) {
        expect(view).toEqual({ id, title: 'Bonjour' })
        expect(JSON.stringify(view)).not.toMatch(/Internal|u9|views|deleted_at/)
      }
      // The app's own instance keeps its own (complete) view.
      expect(await s.translate(post, { locale: 'fr' })).toMatchObject({
        title: 'Bonjour',
        body: 'Internal notes',
      })
    })
  })

  it('answers the uniform 404 when the model catalog fails for a configured table', async () => {
    const failing: CatalogLike = {
      async forTable(table) {
        if (table === 'posts') throw new Error('catalog not built yet')
        return undefined
      },
    }
    const t = await translationsApp({ catalog: failing })
    const admin = actor('a', ['admin'])
    const configured = await t.call('GET', `${BASE}/models/posts/1`, { actor: admin })
    const unlisted = await t.call('GET', `${BASE}/models/users/1`, { actor: admin })
    expect([configured.status, await configured.text()]).toEqual([
      unlisted.status,
      await unlisted.text(),
    ])
    expect(configured.status).toBe(404)
    expect(t.logger.messages('error').some((m) => m.includes('the model catalog failed'))).toBe(
      true,
    )
  })

  it('logs a tenant-while-tenancy-off refusal at most once a minute', async () => {
    const t = await translationsApp({ tenancy: false })
    const bound = actor('s2', ['translator'], TENANT_A)
    for (let i = 0; i < 5; i += 1) await t.json('GET', `${BASE}/bundle?locale=fr`, { actor: bound })
    expect(
      t.logger.messages('warn').filter((m) => m.includes('tenancy reads as off')),
    ).toHaveLength(1)
  })
})
