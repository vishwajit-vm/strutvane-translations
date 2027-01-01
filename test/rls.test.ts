/**
 * Row-level security on PostgreSQL (PGlite) as a non-owner runtime role (ADR-0007 rule 4), and the
 * composite foreign keys on both engines: even SQL that forgets the tenant, or names another one,
 * sees and writes nothing outside the transaction's tenant.
 */
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { actor, Post, TENANT_A, TENANT_B, translationsApp } from './helpers/app.ts'

describe('row-level security (PGlite, runtime role)', () => {
  it('reads and writes per tenant under RLS through the API', async () => {
    const fx = await translationsApp({ engine: 'pglite', tenancy: true, runtimeRole: true })
    const who = await fx.connection.run(sql`SELECT current_user AS u`)
    expect(who.rows[0]?.['u']).toBe('app_runtime')
    for (const [tenant, text] of [
      [TENANT_A, 'Réglages A'],
      [TENANT_B, 'Réglages B'],
    ] as const) {
      const res = await fx.json('PUT', '/api/_translations/strings/fr~nav.settings', {
        actor: actor('1', ['translator'], tenant),
        body: { value: text },
      })
      expect(res.status).toBe(200)
    }
    const bundle = await fx.json('GET', '/api/_translations/bundle?locale=fr', {
      actor: actor('1', [], TENANT_A),
    })
    expect((bundle.body['messages'] as Record<string, string>)['nav.settings']).toBe('Réglages A')
  })

  it('hides every row from SQL that names no tenant, and refuses writes into another tenant', async () => {
    const fx = await translationsApp({ engine: 'pglite', tenancy: true, runtimeRole: true })
    const post = await fx.as(TENANT_A, async (service) => {
      await service.set('fr', 'nav.settings', 'Réglages A')
      const created = await Post.forceCreate({ title: 'a', owner_id: '1' })
      await service.setTranslations(created, 'fr', { title: 'b' })
      return Number(created['id'])
    })
    const count = async (table: string, tenantId?: string): Promise<number> => {
      const result = await fx.app.run(() =>
        runWithoutTenant('attack test', () =>
          fx.connection.run(
            unsafeRaw('attack test', sql`SELECT COUNT(*) AS n FROM ${sql.id(table)}`),
            tenantId === undefined ? {} : { tenantId },
          ),
        ),
      )
      return Number(result.rows[0]?.['n'])
    }
    for (const table of ['tenant_translation_overrides', 'post_translations']) {
      // RLS would show the runtime role no rows without a tenant, so framework 0.8 refuses the
      // statement instead of answering 0 (framework#188).
      await expect(count(table), table).rejects.toMatchObject({
        code: 'tenant_bypass_blocked_by_rls',
      })
      expect(await count(table, TENANT_A), table).toBe(1)
      expect(await count(table, TENANT_B), table).toBe(0)
    }
    const forge = (statement: ReturnType<typeof sql>) =>
      fx.app.run(() =>
        runWithoutTenant('attack test', () =>
          fx.connection.run(unsafeRaw('attack test', statement), { tenantId: TENANT_B }),
        ),
      )
    await expect(
      forge(
        sql`INSERT INTO tenant_translation_overrides (tenant_id, locale, key, value) VALUES (${TENANT_A}, 'fr', 'nav.home', 'pwned')`,
      ),
    ).rejects.toThrow()
    await expect(
      forge(
        sql`INSERT INTO post_translations (tenant_id, post_id, locale, field, value) VALUES (${TENANT_A}, ${post}, 'de', 'title', 'x')`,
      ),
    ).rejects.toThrow()
    await expect(
      forge(sql`UPDATE tenant_translation_overrides SET value = 'pwned'`),
    ).resolves.toMatchObject({
      rowsAffected: 0,
    })
  })
})

describe('composite tenant foreign keys (every engine)', () => {
  for (const engine of ['sqlite', 'pglite'] as const)
    it(`refuse a translation of another tenant’s record, even in raw SQL (${engine})`, async () => {
      const fx = await translationsApp({ engine, tenancy: true })
      const postA = await fx.as(TENANT_A, async () =>
        Number((await Post.forceCreate({ title: 'a', owner_id: '1' }))['id']),
      )
      await expect(
        fx.app.run(() =>
          runWithoutTenant('attack test', () =>
            fx.connection.run(
              unsafeRaw(
                'attack test',
                sql`INSERT INTO post_translations (tenant_id, post_id, locale, field, value) VALUES (${TENANT_B}, ${postA}, 'fr', 'title', 'x')`,
              ),
              { tenantId: TENANT_B },
            ),
          ),
        ),
      ).rejects.toThrow()
    })
})

describe('store guards', () => {
  it('refuses to write one tenant’s overrides while another is active', async () => {
    const fx = await translationsApp({ tenancy: true })
    await expect(
      fx.as(TENANT_A, (service) =>
        service.strings.set('fr', 'nav.home', 'x', { scope: 'tenant' }).then(() =>
          // Reach the store directly with another tenant's scope.
          (service.strings as unknown as { scope(): unknown }).scope(),
        ),
      ),
    ).resolves.toMatchObject({ kind: 'tenant', tenant: TENANT_A })
    const { OverrideStore } = await import('../src/store.ts')
    await expect(
      fx.as(TENANT_A, () => new OverrideStore().rows({ kind: 'tenant', tenant: TENANT_B }, 'fr')),
    ).rejects.toMatchObject({ code: 'translations_tenant_required' })
    expect(
      await fx.as(undefined, () =>
        new OverrideStore().rows({ kind: 'tenant', tenant: TENANT_B }, 'fr'),
      ),
    ).toEqual([])
    await expect(
      fx.as(undefined, (s) => s.set('fr', 'nav.home', 'x', { scope: 'tenant' })),
    ).rejects.toMatchObject({
      code: 'translations_tenant_required',
    })
  })
})
