import { describe, expect, it } from 'vitest'
import { isTranslationsError } from '../src/errors.ts'
import { actor, Post, TENANT_A, TENANT_B, translationsApp } from './helpers/app.ts'

async function failure(
  work: Promise<unknown>,
): Promise<{ code: string; issues: { code: string; field: string }[] }> {
  try {
    await work
  } catch (error) {
    if (isTranslationsError(error))
      return {
        code: error.code,
        issues: error.issues.map((i) => ({ code: i.code, field: i.field })),
      }
    throw error
  }
  throw new Error('expected a failure')
}

describe.each(['sqlite', 'pglite'] as const)('strings on %s', (engine) => {
  it('resolves code, then app overrides, then the key', async () => {
    const t = await translationsApp({ engine })
    await t.as(undefined, async (s) => {
      expect(await s.t('nav.home', {}, { locale: 'fr' })).toBe('Accueil')
      expect(await s.t('nav.settings', {}, { locale: 'fr' })).toBe('Settings')
      expect(await s.t('no.such.key', {}, { locale: 'fr' })).toBe('no.such.key')
      await s.set('fr', 'nav.settings', 'Réglages')
      expect(await s.t('nav.settings', {}, { locale: 'fr' })).toBe('Réglages')
      expect(await s.t('nav.settings', {}, { locale: 'fr-CA' })).toBe('Réglages')
      expect(await s.t('nav.settings', {}, { locale: 'en' })).toBe('Settings')
      await s.set('fr', 'invoices.created', 'Facture {number} créée.')
      expect(await s.t('invoices.created', { number: 'F-1' }, { locale: 'fr' })).toBe(
        'Facture F-1 créée.',
      )
    })
  })

  it('a fallback-locale override never hides a code translation of the requested locale', async () => {
    const t = await translationsApp({ engine })
    await t.as(undefined, async (s) => {
      await s.set('en', 'nav.home', 'Start')
      expect(await s.t('nav.home', {}, { locale: 'en' })).toBe('Start')
      expect(await s.t('nav.home', {}, { locale: 'pt-BR' })).toBe('Início')
      expect(await s.t('nav.home', {}, { locale: 'de' })).toBe('Start')
      await s.set('pt-BR', 'nav.home', 'Começo')
      expect(await s.t('nav.home', {}, { locale: 'pt-BR' })).toBe('Começo')
    })
  })

  it('refuses unknown keys, placeholder mismatches, HTML and bad characters', async () => {
    const t = await translationsApp({ engine })
    await t.as(undefined, async (s) => {
      expect((await failure(s.set('fr', 'no.such', 'x'))).issues[0]?.code).toBe('unknown_message')
      expect(
        (await failure(s.set('fr', 'invoices.created', 'Facture créée.'))).issues[0]?.code,
      ).toBe('placeholder_missing')
      expect(
        (await failure(s.set('fr', 'invoices.created', 'Facture {number} {secret}'))).issues[0]
          ?.code,
      ).toBe('placeholder_unknown')
      expect(
        (await failure(s.set('fr', 'nav.home', '<img src=x onerror=alert(1)>'))).issues[0]?.code,
      ).toBe('html_not_allowed')
      expect(
        (await failure(s.set('fr', 'help.notice', 'Lisez les <b>conditions</b>.'))).issues[0]?.code,
      ).toBe('html_not_allowed')
      await s.set('fr', 'html.notice', 'Lisez les <b>conditions</b>.')
      expect(
        (await failure(s.set('fr', 'html.notice', '<b onclick="x">c</b>'))).issues[0]?.code,
      ).toBe('html_not_allowed')
      expect((await failure(s.set('fr', 'nav.home', 'Acc\u202Eueil'))).issues[0]?.code).toBe(
        'invalid_characters',
      )
      expect((await failure(s.set('it', 'nav.home', 'Casa'))).issues[0]?.code).toBe(
        'locale_not_allowed',
      )
      expect((await failure(s.set('fr', 'nav.home', 'x'.repeat(2001)))).issues[0]?.code).toBe(
        'too_long',
      )
    })
  })

  it('keeps tenants apart', async () => {
    const t = await translationsApp({ engine, tenancy: true })
    await t.as(TENANT_A, (s) => s.set('fr', 'nav.settings', 'Réglages A'))
    await t.as(undefined, (s) => s.set('fr', 'nav.settings', 'Réglages'))
    expect(await t.as(TENANT_A, (s) => s.t('nav.settings', {}, { locale: 'fr' }))).toBe(
      'Réglages A',
    )
    expect(await t.as(TENANT_B, (s) => s.t('nav.settings', {}, { locale: 'fr' }))).toBe('Réglages')
    expect(await t.as(undefined, (s) => s.t('nav.settings', {}, { locale: 'fr' }))).toBe('Réglages')
  })
})

describe.each(['sqlite', 'pglite'] as const)('content on %s', (engine) => {
  it('stores and resolves translated fields', async () => {
    const t = await translationsApp({ engine })
    const post = await t.as(undefined, () =>
      Post.forceCreate({ title: 'Hello', body: 'World', owner_id: '1' }),
    )
    await t.as(undefined, async (s) => {
      await s.setTranslations(post, 'fr', { title: 'Bonjour' })
      expect(await s.translationsOf(post)).toEqual({ fr: { title: 'Bonjour' } })
      const fr = await s.translate(post, { locale: 'fr-CA' })
      expect(fr['title']).toBe('Bonjour')
      expect(fr['body']).toBe('World')
      expect((await s.translate(post, { locale: 'de' }))['title']).toBe('Hello')
      await s.setTranslations(post, 'fr', { title: null })
      expect(await s.translationsOf(post)).toEqual({})
    })
  })
})

describe('http smoke', () => {
  it('serves a bundle with an ETag and refuses anonymous admins', async () => {
    const t = await translationsApp()
    const first = await t.call('GET', '/api/_translations/bundle?locale=fr')
    expect(first.status).toBe(200)
    const etag = first.headers.get('etag') ?? ''
    const body = (await first.json()) as { messages: Record<string, string> }
    expect(body.messages['nav.home']).toBe('Accueil')
    const again = await t.call('GET', '/api/_translations/bundle?locale=fr', {
      headers: { 'if-none-match': etag },
    })
    expect(again.status).toBe(304)
    expect((await t.json('GET', '/api/_translations/strings?locale=fr')).status).toBe(401)
    const put = await t.json('PUT', '/api/_translations/strings/fr~nav.settings', {
      actor: actor('1', ['translator']),
      body: { value: 'Réglages' },
    })
    expect(put.status).toBe(200)
    expect(
      (
        await t.json('GET', '/api/_translations/strings?locale=fr', {
          actor: actor('2', ['viewer']),
        })
      ).status,
    ).toBe(200)
  })
})
