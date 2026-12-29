/**
 * The JSON API as an attacker sees it: deny by default, scope from the request, no enumeration,
 * strict queries and bodies, XSS payloads refused, oversized imports, the bundle's caching.
 */
import { sql } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { actor, Post, TENANT_A, TENANT_B, translationsApp } from './helpers/app.ts'

const BASE = '/api/_translations'
const translator = actor('t1', ['translator'])
const viewer = actor('v1', ['viewer'])
const nobody = actor('n1')

describe('deny by default', () => {
  it('needs a user, then the permission, for every admin route', async () => {
    const t = await translationsApp()
    const routes: [string, string, unknown?][] = [
      ['GET', `${BASE}/strings`],
      ['GET', `${BASE}/strings/fr~nav.home`],
      ['GET', `${BASE}/missing?locale=fr`],
      ['GET', `${BASE}/export?locale=fr`],
      ['PUT', `${BASE}/strings/fr~nav.home`, { value: 'x' }],
      ['DELETE', `${BASE}/strings/fr~nav.home`],
      ['POST', `${BASE}/import`, { locale: 'fr', messages: {} }],
    ]
    for (const [method, path, body] of routes) {
      const anonymous = await t.json(method, path, { ...(body === undefined ? {} : { body }) })
      expect(anonymous.status, `${method} ${path}`).toBe(401)
      const denied = await t.json(method, path, {
        actor: nobody,
        ...(body === undefined ? {} : { body }),
      })
      expect(denied.status, `${method} ${path}`).toBe(403)
      expect(denied.body['code']).toBe('translations_forbidden')
    }
    for (const [method, path, body] of routes.slice(4)) {
      const readOnly = await t.json(method, path, {
        actor: viewer,
        ...(body === undefined ? {} : { body }),
      })
      expect(readOnly.status, `${method} ${path}`).toBe(403)
    }
  })

  it('refuses when the provider throws, hangs or answers oddly', async () => {
    const t = await translationsApp()
    const permissions = t.permissions
    if (permissions === null) throw new Error('setup')
    for (const mode of ['throw', 'odd'] as const) {
      permissions.mode = mode
      expect((await t.json('GET', `${BASE}/strings`, { actor: translator })).status).toBe(403)
    }
    permissions.mode = 'hang'
    const started = Date.now()
    expect((await t.json('GET', `${BASE}/strings`, { actor: translator })).status).toBe(403)
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(t.logger.messages('warn').some((m) => m.includes('permission check failed'))).toBe(true)
  })

  it('a caller without the permission learns nothing from a bad query', async () => {
    const t = await translationsApp()
    expect((await t.json('GET', `${BASE}/strings?nope=1`, { actor: nobody })).status).toBe(403)
    expect((await t.json('GET', `${BASE}/strings?nope=1`, { actor: viewer })).status).toBe(400)
  })

  it('passes the locale and scope to the permission check', async () => {
    const t = await translationsApp()
    await t.json('PUT', `${BASE}/strings/pt-br~nav.home`, {
      actor: translator,
      body: { value: 'Início!' },
    })
    expect(t.permissions?.seen.at(-1)).toMatchObject({
      permission: 'translations.update',
      context: { locale: 'pt-BR', scope: 'app' },
    })
  })
})

describe('strings API', () => {
  it('lists, shows, sets and forgets strings', async () => {
    const t = await translationsApp()
    const set = await t.json('PUT', `${BASE}/strings/fr~nav.settings`, {
      actor: translator,
      body: { value: 'Réglages' },
    })
    expect(set.status).toBe(200)
    expect(set.body['data']).toMatchObject({
      ref: 'fr~nav.settings',
      value: 'Réglages',
      origin: 'app',
      overridden: true,
      app: 'Réglages',
      tenant: null,
      source: 'Settings',
    })
    const list = await t.json('GET', `${BASE}/strings?locale=fr&q=nav.&limit=1`, { actor: viewer })
    const data = list.body['data'] as { key: string; value: string }[]
    expect(data).toEqual([
      expect.objectContaining({ key: 'nav.home', value: 'Accueil', origin: 'code' }),
    ])
    const meta = list.body['meta'] as { next_cursor: string }
    expect(meta.next_cursor).toBe('nav.home')
    const next = await t.json(
      'GET',
      `${BASE}/strings?locale=fr&q=nav.&cursor=${meta.next_cursor}`,
      {
        actor: viewer,
      },
    )
    expect((next.body['data'] as { key: string }[]).map((r) => r.key)).toEqual(['nav.settings'])
    const changed = await t.json('GET', `${BASE}/strings?locale=fr&overridden=true`, {
      actor: viewer,
    })
    expect((changed.body['data'] as { key: string }[]).map((r) => r.key)).toEqual(['nav.settings'])
    const untouched = await t.json('GET', `${BASE}/strings?locale=fr&q=nav.&overridden=false`, {
      actor: viewer,
    })
    expect((untouched.body['data'] as { key: string }[]).map((r) => r.key)).toEqual(['nav.home'])
    const fallback = await t.json('GET', `${BASE}/strings?q=nav.home`, { actor: viewer })
    expect((fallback.body['data'] as { locale: string }[])[0]?.locale).toBe('en')
    const show = await t.json('GET', `${BASE}/strings/fr~invoices.created`, { actor: viewer })
    expect(show.body['data']).toMatchObject({
      placeholders: ['number'],
      code: 'Invoice {number} created.',
    })
    expect(
      (await t.json('DELETE', `${BASE}/strings/fr~nav.settings`, { actor: translator })).status,
    ).toBe(204)
    expect(
      (await t.json('DELETE', `${BASE}/strings/fr~nav.settings`, { actor: translator })).status,
    ).toBe(204)
    const after = await t.json('GET', `${BASE}/strings/fr~nav.settings`, { actor: viewer })
    expect(after.body['data']).toMatchObject({ value: 'Settings', overridden: false })
  })

  it('answers the same 404 for every unknown or malformed ref', async () => {
    const t = await translationsApp()
    for (const ref of ['fr~no.such', 'it~nav.home', 'fr', '~nav.home', 'fr~<x>', 'f!~nav.home'])
      for (const method of ['GET', 'PUT', 'DELETE']) {
        const res = await t.json(method, `${BASE}/strings/${encodeURIComponent(ref)}`, {
          actor: translator,
          ...(method === 'PUT' ? { body: { value: 'x' } } : {}),
        })
        expect([404, 422], `${method} ${ref}`).toContain(res.status)
        if (res.status === 422) expect(ref).toBe('it~nav.home')
      }
  })

  it('refuses XSS payloads, placeholder tricks and invisible characters', async () => {
    const t = await translationsApp()
    const attempts: [string, string, string][] = [
      ['nav.home', '<img src=x onerror=alert(1)>', 'html_not_allowed'],
      ['nav.home', '<script>alert(1)</script>', 'html_not_allowed'],
      ['nav.home', '<svg/onload=alert(1)>', 'html_not_allowed'],
      ['nav.home', '<!--x-->', 'html_not_allowed'],
      ['html.notice', '<b onmouseover="x">terms</b>', 'html_not_allowed'],
      ['html.notice', '<a href="javascript:alert(1)">x</a>', 'html_not_allowed'],
      ['invoices.created', 'Facture {number} {__proto__}', 'placeholder_unknown'],
      ['invoices.created', 'Facture', 'placeholder_missing'],
      ['invoices.created', 'Facture {number', 'malformed_message'],
      ['nav.home', 'Accueil\u202Egnp.exe', 'invalid_characters'],
      ['nav.home', 'Acc\u200Bueil', 'invalid_characters'],
    ]
    for (const [key, value, code] of attempts) {
      const res = await t.json('PUT', `${BASE}/strings/fr~${key}`, {
        actor: translator,
        body: { value },
      })
      expect(res.status, value).toBe(422)
      expect(
        (res.body['issues'] as { code: string }[]).map((i) => i.code),
        value,
      ).toContain(code)
      expect(JSON.stringify(res.body), value).not.toContain('onerror')
    }
    const safe = await t.json('PUT', `${BASE}/strings/fr~html.notice`, {
      actor: translator,
      body: { value: 'Lisez les <b>conditions</b>.' },
    })
    expect(safe.status).toBe(200)
  })

  it('checks bodies and queries strictly', async () => {
    const t = await translationsApp()
    const put = (body: unknown, raw?: string) =>
      t.json('PUT', `${BASE}/strings/fr~nav.home`, {
        actor: translator,
        ...(raw === undefined ? { body } : {}),
      })
    expect((await put({ value: 'x', tenant_id: TENANT_B })).status).toBe(422)
    expect((await put({})).status).toBe(422)
    expect((await put(['x'])).status).toBe(422)
    expect((await put({ value: 3 })).status).toBe(422)
    const malformed = await t.call('PUT', `${BASE}/strings/fr~nav.home`, {
      actor: translator,
      raw: '{bad',
    })
    expect(malformed.status).toBe(400)
    for (const query of [
      'limit=0',
      'limit=1000',
      'locale=fr&locale=de',
      'q=%3Cscript%3E',
      'cursor=a%20b',
      'extra=1',
    ])
      expect(
        (await t.json('GET', `${BASE}/strings?${query}`, { actor: viewer })).status,
        query,
      ).toBe(400)
    expect((await t.json('GET', `${BASE}/strings?locale=it`, { actor: viewer })).status).toBe(422)
    expect((await t.json('GET', `${BASE}/strings/fr~nav.home?x=1`, { actor: viewer })).status).toBe(
      400,
    )
  })
})

describe('missing, export and import', () => {
  it('pages the missing keys of a locale', async () => {
    const t = await translationsApp()
    const first = await t.json('GET', `${BASE}/missing?locale=fr&limit=2`, { actor: viewer })
    expect(first.status).toBe(200)
    const data = first.body['data'] as {
      key: string
      ref: string
      source: string
      updatedAt: null
    }[]
    expect(data).toHaveLength(2)
    expect(data[0]?.ref.startsWith('fr~')).toBe(true)
    const meta = first.body['meta'] as { next_cursor: string | null; total: number }
    expect(meta.total).toBeGreaterThan(2)
    const second = await t.json(
      'GET',
      `${BASE}/missing?locale=fr&limit=2&cursor=${meta.next_cursor}`,
      {
        actor: viewer,
      },
    )
    expect(((second.body['data'] as { key: string }[])[0]?.key ?? '') > (data[1]?.key ?? '')).toBe(
      true,
    )
    const keys = async () => {
      const all = await t.json('GET', `${BASE}/missing?locale=fr&limit=100`, { actor: viewer })
      return (all.body['data'] as { key: string }[]).map((r) => r.key)
    }
    expect(await keys()).toContain('invoices.created')
    await t.json('PUT', `${BASE}/strings/fr~invoices.created`, {
      actor: translator,
      body: { value: 'Facture {number} créée.' },
    })
    expect(await keys()).not.toContain('invoices.created')
    const none = await t.json('GET', `${BASE}/missing`, { actor: viewer })
    expect(none.body['data']).toEqual([])
  })

  it('imports all or nothing and exports overrides', async () => {
    const t = await translationsApp()
    const bad = await t.json('POST', `${BASE}/import`, {
      actor: translator,
      body: {
        locale: 'fr',
        messages: {
          'nav.home': 'Maison',
          'invoices.created': 'oops',
          '<script>': 'x',
          'no.such': 'y',
        },
      },
    })
    expect(bad.status).toBe(422)
    const issues = bad.body['issues'] as { code: string; field: string }[]
    expect(issues.map((i) => i.code).sort()).toEqual([
      'invalid_key',
      'placeholder_missing',
      'unknown_message',
    ])
    expect(JSON.stringify(bad.body)).not.toContain('<script>')
    expect(
      (await t.json('GET', `${BASE}/export?locale=fr`, { actor: viewer })).body['messages'],
    ).toEqual({})
    const dry = await t.json('POST', `${BASE}/import`, {
      actor: translator,
      body: { locale: 'fr', messages: { 'nav.settings': 'Réglages' }, dryRun: true },
    })
    expect(dry.body['data']).toMatchObject({ dryRun: true, written: 1 })
    const ok = await t.json('POST', `${BASE}/import`, {
      actor: translator,
      body: { locale: 'fr', messages: { 'nav.settings': 'Réglages', 'nav.home': 'Maison' } },
    })
    expect(ok.body['data']).toMatchObject({ locale: 'fr', scope: 'app', written: 2, removed: 0 })
    const replace = await t.json('POST', `${BASE}/import`, {
      actor: translator,
      body: { locale: 'fr', messages: { 'nav.settings': 'Paramètres' }, mode: 'replace' },
    })
    expect(replace.body['data']).toMatchObject({ written: 1, removed: 1 })
    const exported = await t.json('GET', `${BASE}/export?locale=fr`, { actor: viewer })
    expect(exported.body).toEqual({
      locale: 'fr',
      scope: 'app',
      messages: { 'nav.settings': 'Paramètres' },
    })
    const effective = await t.json('GET', `${BASE}/export?locale=fr&effective=true`, {
      actor: viewer,
    })
    expect((effective.body['messages'] as Record<string, string>)['nav.home']).toBe('Accueil')
  })

  it('refuses an import with too many keys before reading them', async () => {
    const t = await translationsApp({ settings: { locales: ['en', 'fr'], maxImportKeys: 3 } })
    const messages = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`k${i}`, 'x']))
    const res = await t.json('POST', `${BASE}/import`, {
      actor: translator,
      body: { locale: 'fr', messages },
    })
    expect(res.status).toBe(422)
    expect((res.body['issues'] as { code: string }[]).map((i) => i.code)).toEqual(['too_many'])
    const many = Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`bad key ${i}`, 'x']))
    const capped = await t.json('POST', `${BASE}/import`, {
      actor: translator,
      body: { locale: 'it', messages: many },
    })
    expect((capped.body['issues'] as unknown[]).length).toBeLessThanOrEqual(20)
  })
})

describe('bundle', () => {
  it('negotiates the locale, answers 304 on a matching ETag, and never caches publicly', async () => {
    const t = await translationsApp()
    const res = await t.call('GET', `${BASE}/bundle`, {
      headers: { 'accept-language': 'fr-CA,fr;q=0.9' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-cache')
    expect(res.headers.get('vary')).toContain('Accept-Language')
    const body = (await res.json()) as { locale: string; messages: Record<string, string> }
    expect(body.locale).toBe('fr')
    expect(body.messages['nav.home']).toBe('Accueil')
    const etag = res.headers.get('etag') ?? ''
    expect(etag).toMatch(/^"[A-Za-z0-9_-]{43}"$/)
    expect(
      (await t.call('GET', `${BASE}/bundle?locale=fr`, { headers: { 'if-none-match': etag } }))
        .status,
    ).toBe(304)
    await t.as(undefined, (s) => s.set('fr', 'nav.settings', 'Réglages'))
    const changed = await t.call('GET', `${BASE}/bundle?locale=fr`, {
      headers: { 'if-none-match': etag },
    })
    expect(changed.status).toBe(200)
    expect(changed.headers.get('etag')).not.toBe(etag)
    expect((await t.json('GET', `${BASE}/bundle?locale=it`)).status).toBe(404)
    expect((await t.json('GET', `${BASE}/bundle?locale=<x>`)).status).toBe(400)
    const english = await t.json('GET', `${BASE}/bundle`)
    expect(english.body['locale']).toBe('en')
  })

  it('serves only included prefixes, and needs a user when not public', async () => {
    const t = await translationsApp({
      settings: { locales: ['en', 'fr'], bundle: { public: false, include: ['nav.'] } },
    })
    expect((await t.json('GET', `${BASE}/bundle?locale=fr`)).status).toBe(401)
    const res = await t.json('GET', `${BASE}/bundle?locale=fr`, { actor: nobody })
    expect(Object.keys(res.body['messages'] as object).sort()).toEqual(['nav.home', 'nav.settings'])
  })
})

describe('tenancy', () => {
  it('a team writes only its own overrides; the app’s stay apart', async () => {
    const t = await translationsApp({ tenancy: true })
    const teamA = actor('a1', ['translator'], TENANT_A)
    const teamB = actor('b1', ['translator'], TENANT_B)
    const platform = actor('p1', ['translator'])
    await t.json('PUT', `${BASE}/strings/fr~nav.settings`, {
      actor: platform,
      body: { value: 'Réglages' },
    })
    const put = await t.json('PUT', `${BASE}/strings/fr~nav.settings`, {
      actor: teamA,
      body: { value: 'Réglages A' },
    })
    expect(put.body['data']).toMatchObject({
      origin: 'tenant',
      tenant: 'Réglages A',
      app: 'Réglages',
    })
    expect(t.permissions?.seen.at(-1)?.context).toMatchObject({ scope: 'tenant' })
    const bundleA = await t.json('GET', `${BASE}/bundle?locale=fr`, { actor: teamA })
    expect((bundleA.body['messages'] as Record<string, string>)['nav.settings']).toBe('Réglages A')
    const bundleB = await t.json('GET', `${BASE}/bundle?locale=fr`, { actor: teamB })
    expect((bundleB.body['messages'] as Record<string, string>)['nav.settings']).toBe('Réglages')
    const exportB = await t.json('GET', `${BASE}/export?locale=fr`, { actor: teamB })
    expect(exportB.body).toMatchObject({ scope: 'tenant', messages: {} })
    // A team deleting "its" override can't touch the app's.
    await t.json('DELETE', `${BASE}/strings/fr~nav.settings`, { actor: teamB })
    const platformView = await t.json('GET', `${BASE}/strings/fr~nav.settings`, { actor: platform })
    expect(platformView.body['data']).toMatchObject({ app: 'Réglages', tenant: null })
    const importA = await t.json('POST', `${BASE}/import`, {
      actor: teamA,
      body: { locale: 'fr', messages: {}, mode: 'replace' },
    })
    expect(importA.body['data']).toMatchObject({ scope: 'tenant', removed: 1 })
    expect(
      (await t.json('GET', `${BASE}/strings/fr~nav.settings`, { actor: platform })).body['data'],
    ).toMatchObject({
      app: 'Réglages',
    })
  })

  it('a request with a tenant while tenancy reads as off is refused, never the app scope', async () => {
    // The request carries a tenant (the app's hook resolved one) but tenancy is off: 503, logged.
    const app = await translationsApp({ tenancy: false })
    const bound = actor('s2', ['translator'], TENANT_A)
    for (const [method, path, body] of [
      ['GET', `${BASE}/strings`, undefined],
      ['PUT', `${BASE}/strings/fr~nav.settings`, { value: 'Réglages' }],
      ['GET', `${BASE}/bundle?locale=fr`, undefined],
      ['GET', `${BASE}/models/posts/1`, undefined],
    ] as const) {
      const res = await app.json(method, path, {
        actor: bound,
        ...(body === undefined ? {} : { body }),
      })
      expect([res.status, res.body['code']], path).toEqual([503, 'translations_unavailable'])
    }
    expect(app.logger.messages('warn').some((m) => m.includes('tenancy reads as off'))).toBe(true)
    expect(await app.raw(sql`SELECT * FROM translation_overrides`)).toEqual([])
  })
})

describe('model routes', () => {
  it('needs record view (404) and update (403), without enumeration', async () => {
    const t = await translationsApp()
    const { mine, other } = await t.as(undefined, async () => ({
      mine: Number((await Post.forceCreate({ title: 'Hello', owner_id: 'u1' }))['id']),
      other: Number((await Post.forceCreate({ title: 'Secret', owner_id: 'u2' }))['id']),
    }))
    const owner = actor('u1')
    const readonly = actor('u1', ['readonly'])
    const put = (
      id: number | string,
      who = owner,
      body: unknown = { fields: { title: 'Bonjour' } },
    ) => t.json('PUT', `${BASE}/models/posts/${id}/fr`, { actor: who, body })
    expect((await put(mine)).status).toBe(200)
    const show = await t.json('GET', `${BASE}/models/posts/${mine}`, { actor: owner })
    expect(show.body['data']).toMatchObject({
      table: 'posts',
      sourceLocale: 'en',
      locales: ['fr', 'pt-BR', 'de'],
      source: { title: 'Hello', body: null },
      translations: { fr: { title: 'Bonjour' } },
    })
    expect(JSON.stringify(show.body)).not.toContain('owner_id')
    for (const path of [
      `posts/${other}`,
      'posts/9999',
      'posts/x%20y',
      'users/1',
      'translation_overrides/1',
      'Posts/1',
    ])
      expect((await t.json('GET', `${BASE}/models/${path}`, { actor: owner })).status, path).toBe(
        404,
      )
    expect((await put(other)).status).toBe(404)
    expect((await put(mine, readonly)).status).toBe(403)
    expect((await t.json('GET', `${BASE}/models/posts/${mine}`)).status).toBe(401)
    expect((await put(mine, owner, { fields: { title: '<b>x</b>' }, extra: 1 })).status).toBe(422)
    expect((await put(mine, owner, { fields: { owner_id: 'u2' } })).status).toBe(422)
    expect(
      (
        await t.json('PUT', `${BASE}/models/posts/${mine}/en`, {
          actor: owner,
          body: { fields: { title: 'x' } },
        })
      ).status,
    ).toBe(422)
    expect(
      (await t.json('DELETE', `${BASE}/models/posts/${mine}/fr`, { actor: readonly })).status,
    ).toBe(403)
    expect(
      (await t.json('DELETE', `${BASE}/models/posts/${mine}/fr`, { actor: owner })).status,
    ).toBe(204)
    expect(
      (await t.json('GET', `${BASE}/models/posts/${mine}`, { actor: owner })).body['data'],
    ).toMatchObject({
      translations: {},
    })
  })

  it('a team never reaches another team’s record', async () => {
    const t = await translationsApp({ tenancy: true })
    const id = await t.as(TENANT_A, async () =>
      Number((await Post.forceCreate({ title: 'A', owner_id: 'u1' }))['id']),
    )
    const other = actor('u1', [], TENANT_B)
    expect((await t.json('GET', `${BASE}/models/posts/${id}`, { actor: other })).status).toBe(404)
    expect(
      (
        await t.json('PUT', `${BASE}/models/posts/${id}/fr`, {
          actor: other,
          body: { fields: { title: 'x' } },
        })
      ).status,
    ).toBe(404)
    expect(
      (await t.json('GET', `${BASE}/models/posts/${id}`, { actor: actor('u1', [], TENANT_A) }))
        .status,
    ).toBe(200)
  })

  it('answers 404 on framework 0.5.8 (no model catalog), even for a registered class, and needs a tenant in a tenancy app', async () => {
    const t = await translationsApp({ catalog: false, registerModels: true })
    const id = await t.as(undefined, async () =>
      Number((await Post.forceCreate({ title: 'A', owner_id: 'u1' }))['id']),
    )
    const admin = actor('u1', ['admin'])
    for (const method of ['GET', 'DELETE'] as const) {
      const path = method === 'GET' ? `${BASE}/models/posts/${id}` : `${BASE}/models/posts/${id}/fr`
      expect((await t.json(method, path, { actor: admin })).status).toBe(404)
    }
    expect(
      (
        await t.json('PUT', `${BASE}/models/posts/${id}/fr`, {
          actor: admin,
          body: { fields: { title: 'x' } },
        })
      ).status,
    ).toBe(404)
    expect(
      t.logger.messages('warn').filter((m) => m.includes('need the framework’s model catalog')),
    ).toHaveLength(1)
    // App code still translates through the registered class.
    await t.as(undefined, (s) =>
      s.setTranslations({ table: 'posts', id }, 'fr', { title: 'Salut' }),
    )
    const tenancy = await translationsApp({ tenancy: true })
    const platform = actor('admin', ['admin'])
    const res = await tenancy.json('GET', `${BASE}/models/posts/1`, { actor: platform })
    expect([res.status, res.body['code']]).toEqual([403, 'translations_tenant_required'])
  })

  it('never echoes a request’s field names', async () => {
    const t = await translationsApp()
    const id = await t.as(undefined, async () =>
      Number((await Post.forceCreate({ title: 'A', owner_id: 'u1' }))['id']),
    )
    const res = await t.json('PUT', `${BASE}/models/posts/${id}/fr`, {
      actor: actor('u1'),
      body: { fields: { '<img src=x onerror=alert(1)>': 'x' } },
    })
    expect(res.status).toBe(422)
    expect(JSON.stringify(res.body)).not.toContain('onerror')
  })
})

describe('per-locale permissions', () => {
  it('asks again with the imported locale, and names the locale a list reads', async () => {
    const t = await translationsApp()
    const fr = actor('f1', ['fr-translator'])
    const imported = (locale: string) =>
      t.json('POST', `${BASE}/import`, {
        actor: fr,
        body: { locale, messages: { 'nav.settings': 'Réglages' } },
      })
    expect((await imported('de')).status).toBe(403)
    expect((await imported('fr')).status).toBe(200)
    t.permissions?.seen.splice(0)
    await t.json('GET', `${BASE}/strings`, { actor: fr })
    await t.json('GET', `${BASE}/missing`, { actor: fr })
    expect(t.permissions?.seen.map((s) => s.context?.['locale'])).toEqual(['en', 'en'])
  })
})
