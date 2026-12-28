/**
 * Translatable model content on real engines: the side tables, the fallback chain, batches, the
 * app's own class (global scopes), UUID keys, querying through the relation and sorting.
 */
import { describe, expect, it } from 'vitest'
import { MAX_BATCH } from '../src/content.ts'
import { isTranslationsError } from '../src/errors.ts'
import { sortByTranslation, whereTranslation } from '../src/query.ts'
import { Post, Project, TENANT_A, TENANT_B, translationsApp } from './helpers/app.ts'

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

describe.each(['sqlite', 'pglite'] as const)('model content on %s', (engine) => {
  it('falls back L → base(L) → column, and never stores the source locale', async () => {
    const t = await translationsApp({ engine })
    await t.as(undefined, async (s) => {
      const post = await Post.forceCreate({ title: 'Hello', body: 'World', owner_id: '1' })
      await s.setTranslations(post, 'pt-BR', { title: 'Olá' })
      expect((await s.translate(post, { locale: 'pt-BR' }))['title']).toBe('Olá')
      expect((await s.translate(post, { locale: 'pt' }))['title']).toBe('Hello')
      expect((await s.translate(post, { locale: 'bogus!' }))['title']).toBe('Hello')
      expect((await s.translate(post))['title']).toBe('Hello')
      expect(await codeOf(s.setTranslations(post, 'en', { title: 'Hi' }))).toBe(
        'translations_validation_failed source_locale',
      )
      // Updating replaces; null removes; an update with a race-free re-set is idempotent.
      await s.setTranslations(post, 'pt-BR', { title: 'Oi', body: 'Mundo' })
      await s.setTranslations(post, 'pt-BR', { title: 'Oi' })
      expect(await s.translationsOf(post)).toEqual({ 'pt-BR': { title: 'Oi', body: 'Mundo' } })
      expect(await s.forgetTranslations(post, 'pt-BR')).toBe(2)
      expect(await s.translationsOf(post)).toEqual({})
    })
  })

  it('validates fields: listed, text rules, size, something to change', async () => {
    const t = await translationsApp({ engine })
    await t.as(undefined, async (s) => {
      const post = await Post.forceCreate({ title: 'Hello', owner_id: '1' })
      expect(await codeOf(s.setTranslations(post, 'fr', { owner_id: '2' }))).toBe(
        'translations_validation_failed unknown_field',
      )
      expect(await codeOf(s.setTranslations(post, 'fr', {}))).toBe(
        'translations_validation_failed nothing_to_change',
      )
      expect(await codeOf(s.setTranslations(post, 'fr', { title: 'a\u202Eb' }))).toBe(
        'translations_validation_failed invalid_characters',
      )
      expect(await codeOf(s.setTranslations(post, 'fr', { title: 'x'.repeat(10_001) }))).toBe(
        'translations_validation_failed too_long',
      )
      expect(await codeOf(s.setTranslations(post, 'fr', { title: 3 } as never))).toBe(
        'translations_validation_failed invalid_type',
      )
      expect(
        await codeOf(s.setTranslations(post, 'fr', { title: 'a', body: 'b', extra: 'c' } as never)),
      ).toBe('translations_validation_failed too_many')
      expect(await codeOf(s.setTranslations(post, 'fr', 'title' as never))).toBe(
        'translations_validation_failed invalid_type',
      )
      expect(await codeOf(s.setTranslations(post, 'it', { title: 'Ciao' }))).toBe(
        'translations_validation_failed locale_not_allowed',
      )
      expect(await codeOf(s.forgetTranslations(post, 'it'))).toBe(
        'translations_validation_failed locale_not_allowed',
      )
      // Values are stored as text, never interpreted.
      await s.setTranslations(post, 'fr', { title: "<script>alert('x')</script>" })
      expect((await s.translationsOf(post))['fr']?.['title']).toBe("<script>alert('x')</script>")
    })
  })

  it('refuses records it can not load and tables it does not translate', async () => {
    const t = await translationsApp({ engine })
    await t.as(undefined, async (s) => {
      expect(await codeOf(s.translationsOf({ table: 'posts', id: 999 }))).toBe(
        'translations_not_found',
      )
      expect(await codeOf(s.translationsOf({ table: 'posts', id: '1; drop' }))).toBe(
        'translations_not_found',
      )
      expect(await codeOf(s.translationsOf({ table: 'posts', id: { a: 1 } } as never))).toBe(
        'translations_not_found',
      )
      expect(await codeOf(s.translationsOf({ table: 'users', id: 1 }))).toBe(
        'translations_not_translatable',
      )
      expect(await codeOf(s.translationsOf({}))).toBe('translations_not_translatable')
      expect(await s.content.find('posts', 'x y')).toBeUndefined()
      expect(await s.content.find('users', '1')).toBeUndefined()
      expect(() => s.register({ table: 'users', prototype: {} })).toThrow()
    })
  })

  it('translates UUID-keyed records and batches with one query per table', async () => {
    const t = await translationsApp({ engine })
    await t.as(undefined, async (s) => {
      const project = await Project.forceCreate({
        id: '01937e2a-0000-7000-8000-0000000000f1',
        name: 'Apollo',
      })
      await s.setTranslations(project, 'fr', { name: 'Apollon' })
      const posts = []
      for (const title of ['One', 'Two', 'Three'])
        posts.push(await Post.forceCreate({ title, owner_id: '1' }))
      const [first, second] = posts
      if (first === undefined || second === undefined) throw new Error('setup')
      await s.setTranslations(first, 'fr', { title: 'Un' })
      await s.setTranslations(second, 'fr', { title: 'Deux' })
      const all = await s.withTranslations([...posts, project], { locale: 'fr' })
      expect(all.map((row) => row['title'] ?? row['name'])).toEqual([
        'Un',
        'Deux',
        'Three',
        'Apollon',
      ])
      expect(await s.withTranslations(posts, { locale: 'en' })).toHaveLength(3)
      expect(await codeOf(s.withTranslations(new Array(MAX_BATCH + 1).fill(first)))).toBe(
        'translations_validation_failed too_many',
      )
      const sorted = sortByTranslation(all, 'title', { locale: 'fr' })
      expect(sorted.map((row) => row['title'])).toEqual(['Deux', 'Three', 'Un', undefined])
    })
  })

  it('queries by translated value through the app’s relation', async () => {
    const t = await translationsApp({ engine })
    await t.as(undefined, async (s) => {
      const a = await Post.forceCreate({ title: 'Hello', owner_id: '1' })
      const b = await Post.forceCreate({ title: 'Goodbye', owner_id: '1' })
      await s.setTranslations(a, 'fr', { title: 'Bonjour' })
      await s.setTranslations(b, 'fr', { title: 'Au revoir' })
      const exact = await whereTranslation(Post.query(), 'title', 'Bonjour', {
        locale: 'fr-CA',
      }).get()
      expect(exact.map((row) => row['title'])).toEqual(['Hello'])
      const prefix = await whereTranslation(
        Post.query(),
        'title',
        { startsWith: 'Au' },
        { locale: 'fr' },
      ).get()
      expect(prefix.map((row) => row['title'])).toEqual(['Goodbye'])
      const injection = await whereTranslation(
        Post.query(),
        'title',
        { startsWith: "%' OR 1=1 --" },
        { locale: 'fr' },
      ).get()
      expect(injection).toEqual([])
      const wildcard = await whereTranslation(
        Post.query(),
        'title',
        { startsWith: '%' },
        { locale: 'fr' },
      ).get()
      expect(wildcard).toEqual([])
    })
  })

  it('a registered class applies the app’s global scopes', async () => {
    const t = await translationsApp({ engine })
    await t.as(undefined, async (s) => {
      const archived = await Post.forceCreate({ title: 'archived', owner_id: '1' })
      expect(await codeOf(s.translationsOf({ table: 'posts', id: Number(archived['id']) }))).toBe(
        'translations_not_found',
      )
    })
  })

  it('loads an instance through its own class and keeps the caller’s view of it', async () => {
    const t = await translationsApp({ engine, registerModels: false })
    await t.as(undefined, async (s) => {
      const archived = await Post.forceCreate({ title: 'archived', owner_id: '1' })
      expect(await codeOf(s.translationsOf(archived))).toBe('translations_not_found')
      const post = await Post.forceCreate({ title: 'Hello', owner_id: '1' })
      await s.setTranslations(post, 'fr', { title: 'Bonjour' })
      const id = post['id']
      Object.defineProperty(post, 'toJSON', { value: () => ({ id, title: 'Hello' }) })
      expect(await s.translate(post, { locale: 'fr' })).toEqual({ id, title: 'Bonjour' })
      // A column named `table` never redirects the call to another model.
      Object.defineProperty(post, 'table', { value: 'projects' })
      await s.setTranslations(post, 'de', { title: 'Hallo' })
      expect(await s.translationsOf({ table: 'posts', id: Number(id) })).toEqual({
        fr: { title: 'Bonjour' },
        de: { title: 'Hallo' },
      })
      expect(await codeOf(s.translationsOf({ id: 1 } as never))).toBe(
        'translations_not_translatable',
      )
      expect(await codeOf(s.translationsOf(new Date()))).toBe('translations_not_translatable')
    })
  })

  it('settles concurrent translations of one field', async () => {
    const t = await translationsApp({ engine })
    await t.as(undefined, async (s) => {
      const post = await Post.forceCreate({ title: 'Hello', owner_id: '1' })
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, (_, i) =>
          s.setTranslations(post, 'fr', { title: `Bonjour ${i}` }),
        ),
      )
      expect(results.every((r) => r.status === 'fulfilled')).toBe(true)
      expect(Object.keys((await s.translationsOf(post))['fr'] ?? {})).toEqual(['title'])
    })
  })

  it('deleting a record removes its translations', async () => {
    const t = await translationsApp({ engine })
    await t.as(undefined, async (s) => {
      const post = await Post.forceCreate({ title: 'Hello', owner_id: '1' })
      await s.setTranslations(post, 'fr', { title: 'Bonjour' })
      await post.forceDelete()
    })
    expect(
      await t.raw(
        (await import('@strutvane/framework/database')).sql`SELECT * FROM post_translations`,
      ),
    ).toEqual([])
  })
})

describe.each(['sqlite', 'pglite'] as const)('model content with tenancy on %s', (engine) => {
  it('a record of another team is not found, and its translations stay hidden', async () => {
    const t = await translationsApp({ engine, tenancy: true })
    const post = await t.as(TENANT_A, async (s) => {
      const created = await Post.forceCreate({ title: 'Hello', owner_id: '1' })
      await s.setTranslations(created, 'fr', { title: 'Bonjour' })
      return Number(created['id'])
    })
    await t.as(TENANT_B, async (s) => {
      expect(await codeOf(s.translationsOf({ table: 'posts', id: post }))).toBe(
        'translations_not_found',
      )
      expect(
        await codeOf(s.setTranslations({ table: 'posts', id: post }, 'fr', { title: 'x' })),
      ).toBe('translations_not_found')
      expect(
        await whereTranslation(Post.query(), 'title', 'Bonjour', { locale: 'fr' }).get(),
      ).toEqual([])
    })
    expect(await t.as(TENANT_A, (s) => s.translationsOf({ table: 'posts', id: post }))).toEqual({
      fr: { title: 'Bonjour' },
    })
  })
})
