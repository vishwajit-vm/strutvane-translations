/**
 * The provider in a real booted Application (settings at boot, warnings, screens, routes off,
 * `translations()`), and the four console commands against the app's schema and files.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TranslationsError } from '../src/errors.ts'
import { TranslationService } from '../src/service.ts'
import { TranslationServiceToken } from '../src/tokens.ts'
import { translations } from '../src/translations.ts'
import {
  actor,
  DEFAULT_SETTINGS,
  TENANT_A,
  TENANT_B,
  type TranslationsApp,
  tempDir,
  translationsApp,
} from './helpers/app.ts'

type Out = {
  lines: string[]
  out: Record<string, (line: string) => void>
}

function output(): Out {
  const lines: string[] = []
  const push = (line: string): void => {
    lines.push(line)
  }
  return { lines, out: { success: push, info: push, warn: push, line: push, raw: push } }
}

type Command = { readonly supportsDryRun?: boolean; run(ctx: unknown): Promise<{ data: unknown }> }

function command(fx: TranslationsApp, name: string): Command {
  const found = fx.app.commands.find((c) => c.name === name) as Command | undefined
  if (found === undefined) throw new Error(`${name} is not registered`)
  return found
}

async function failure(work: Promise<unknown>): Promise<string> {
  try {
    await work
  } catch (error) {
    if (error instanceof TranslationsError) return error.message
    throw error
  }
  return 'ok'
}

describe('provider', () => {
  it('fails the boot on an invalid config, naming the setting', async () => {
    await expect(translationsApp({ settings: { locale: ['en'] } })).rejects.toThrow(
      /config\/translations.ts: locale must be one of the known settings/,
    )
  })

  it('binds the service, and translations() finds it inside the app only', async () => {
    const fx = await translationsApp()
    expect(fx.app.make(TranslationServiceToken)).toBeInstanceOf(TranslationService)
    expect(await fx.as(undefined, async (service) => service === translations())).toBe(true)
    expect(() => translations()).toThrow()
  })

  it('says translations_not_installed when the provider is missing', async () => {
    const fx = await translationsApp()
    const { Application } = await import('@strutvane/framework')
    const bare = Application.configure({
      basePath: fx.basePath,
      env: { APP_ENV: 'testing' },
    }).create()
    await expect(bare.run(async () => translations())).rejects.toMatchObject({
      code: 'translations_not_installed',
    })
  })

  it('warns once per missing table, and t() still answers from code', async () => {
    const fx = await translationsApp({ tables: false, tenancy: true })
    const warnings = fx.logger.messages('warn')
    expect(warnings.filter((m) => m.includes('override table'))).toHaveLength(2)
    expect(warnings.filter((m) => m.includes('translatable table'))).toHaveLength(2)
    expect(warnings.filter((m) => m.includes('side table'))).toHaveLength(2)
    expect(await fx.as(undefined, (s) => s.t('nav.home', {}, { locale: 'fr' }))).toBe('Accueil')
    expect(await fx.as(undefined, (s) => s.t('nav.home', {}, { locale: 'fr' }))).toBe('Accueil')
    expect(fx.logger.messages('warn').filter((m) => m.includes('could not be read'))).toHaveLength(
      1,
    )
    const admin = await fx.json('GET', '/api/_translations/strings?locale=fr', {
      actor: actor('1', ['viewer']),
    })
    expect(admin.status).toBe(503)
    expect(admin.body['code']).toBe('translations_unavailable')
  })

  it('warns when no permission provider is bound, and refuses every admin request', async () => {
    const fx = await translationsApp({ permissions: null })
    expect(fx.logger.messages('warn').some((m) => m.includes('no permission provider'))).toBe(true)
    const res = await fx.json('GET', '/api/_translations/strings', {
      actor: actor('1', ['translator']),
    })
    expect(res.status).toBe(403)
  })

  it('lists both screens in the manifest for a viewer, and none for others', async () => {
    const fx = await translationsApp()
    const viewer = await fx.json('GET', '/.well-known/strutvane.json', {
      actor: actor('v', ['viewer']),
    })
    const screens = viewer.body['screens'] as {
      id: string
      title: string
      list: { endpoint: string }
      tabs?: { label: string }[]
    }[]
    expect(screens.map((s) => s.id)).toEqual(['translations', 'translations.missing'])
    expect(screens[0]?.title).toBe('Translations')
    expect(screens[0]?.tabs?.map((tab) => tab.label)).toEqual(['en', 'fr', 'pt-BR', 'de'])
    expect(screens[1]?.list.endpoint).toBe('/api/_translations/missing')
    const other = await fx.json('GET', '/.well-known/strutvane.json', { actor: actor('o') })
    expect(other.body['screens']).toBeUndefined()
    const off = await translationsApp({ settings: { screens: false } })
    const hidden = await off.json('GET', '/.well-known/strutvane.json', {
      actor: actor('v', ['viewer']),
    })
    expect(hidden.body['screens']).toBeUndefined()
  })

  it('mounts nothing with routes off, and serves a custom path', async () => {
    const off = await translationsApp({ settings: { routes: false } })
    expect((await off.call('GET', '/api/_translations/bundle')).status).toBe(404)
    const custom = await translationsApp({ settings: { path: '/api/_i18n' } })
    expect((await custom.call('GET', '/api/_i18n/bundle')).status).toBe(200)
  })

  it('uses the app cache when it has one, and refreshes it after a write', async () => {
    const fx = await translationsApp()
    await fx.as(undefined, (s) => s.t('nav.settings', {}, { locale: 'fr' }))
    await fx.as(undefined, (s) => s.set('fr', 'nav.settings', 'Réglages'))
    expect(await fx.as(undefined, (s) => s.t('nav.settings', {}, { locale: 'fr' }))).toBe(
      'Réglages',
    )
    await fx.as(undefined, (s) => s.forget('fr', 'nav.settings'))
    expect(await fx.as(undefined, (s) => s.t('nav.settings', {}, { locale: 'fr' }))).toBe(
      'Settings',
    )
  })

  it('an app-wide write reaches tenant requests at once (the real cache repository)', async () => {
    const fx = await translationsApp({ tenancy: true })
    const read = (tenant: string | undefined) =>
      fx.as(tenant, (s) => s.t('nav.settings', {}, { locale: 'fr' }))
    await fx.as(undefined, (s) => s.set('fr', 'nav.settings', 'Ancien'))
    expect(await read(TENANT_A)).toBe('Ancien')
    expect(await read(undefined)).toBe('Ancien')
    await fx.as(undefined, (s) => s.set('fr', 'nav.settings', 'Nouveau'))
    expect(await read(TENANT_A)).toBe('Nouveau')
    await fx.as(undefined, (s) => s.forget('fr', 'nav.settings'))
    expect(await read(TENANT_A)).toBe('Settings')
    await fx.as(TENANT_A, (s) => s.set('fr', 'nav.settings', 'Équipe A'))
    expect(await read(TENANT_A)).toBe('Équipe A')
    expect(await read(TENANT_B)).toBe('Settings')
  })

  it('reads the database with the cache off, and warns for an unknown cache store', async () => {
    const off = await translationsApp({ settings: { cacheTtl: 0, locales: ['en', 'fr'] } })
    await off.as(undefined, (s) => s.set('fr', 'nav.settings', 'Réglages'))
    expect(await off.as(undefined, (s) => s.t('nav.settings', {}, { locale: 'fr' }))).toBe(
      'Réglages',
    )
    const unknown = await translationsApp({
      settings: { cacheStore: 'nope', locales: ['en', 'fr'] },
    })
    expect(await unknown.as(undefined, (s) => s.t('nav.home', {}, { locale: 'fr' }))).toBe(
      'Accueil',
    )
    expect(
      unknown.logger.messages('warn').some((m) => m.includes('cache store is not available')),
    ).toBe(true)
  })
})

/** The side tables the helper migrates, left out of the snapshot: "not created yet". */
const SIDE_TABLES = ['post_translations', 'project_translations', 'country_translations']

describe('translations:table', () => {
  it('writes the side table once, with the parent key type and tenancy', async () => {
    const fx = await translationsApp({ tenancy: true, hiddenTables: SIDE_TABLES })
    const { out, lines } = output()
    const table = command(fx, 'translations:table')
    const first = (await table.run({ args: { table: 'posts' }, flags: {}, out })) as {
      data: { written: boolean; file: string }
    }
    expect(first.data.written).toBe(true)
    const folder = join(fx.basePath, 'database', 'migrations')
    const source = readFileSync(join(folder, first.data.file), 'utf8')
    expect(source).toContain("t.foreignId('post_id').constrained('posts')")
    expect(source).toContain('t.tenant()')
    expect(lines.join('\n')).toContain('translations()')
    const again = (await table.run({ args: { table: 'posts' }, flags: {}, out })) as {
      data: { written: boolean }
    }
    expect(again.data.written).toBe(false)
    expect(readdirSync(folder)).toHaveLength(1)
    const uuid = (await table.run({ args: { table: 'projects' }, flags: {}, out })) as {
      data: { file: string }
    }
    expect(readFileSync(join(folder, uuid.data.file), 'utf8')).toContain(
      "t.foreignUuid('project_id')",
    )
  })

  it('refuses an existing side table it did not write, and a field that is not text', async () => {
    const fx = await translationsApp()
    const { out } = output()
    const table = command(fx, 'translations:table')
    await expect(table.run({ args: { table: 'posts' }, flags: {}, out })).rejects.toThrow(
      /post_translations already exists in the schema/,
    )
    const fresh = await translationsApp({
      hiddenTables: SIDE_TABLES,
      settings: { ...DEFAULT_SETTINGS, models: { posts: { fields: ['title', 'views'] } } },
    })
    await expect(
      command(fresh, 'translations:table').run({ args: { table: 'posts' }, flags: {}, out }),
    ).rejects.toThrow(/posts.views is not a string or text column/)
  })

  it('refuses a create_<side>_table migration it did not write', async () => {
    const fx = await translationsApp({ hiddenTables: SIDE_TABLES })
    const folder = join(fx.basePath, 'database', 'migrations')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, '2025_01_01_000000_create_post_translations_table.ts'), '// mine\n')
    const { out } = output()
    await expect(
      command(fx, 'translations:table').run({ args: { table: 'posts' }, flags: {}, out }),
    ).rejects.toThrow(/this package did not write it/)
  })

  it('follows the parent table’s tenancy, not the override tables', async () => {
    const fx = await translationsApp({
      tenancy: true,
      hiddenTables: ['tenant_translation_overrides', ...SIDE_TABLES],
    })
    const { out } = output()
    const result = (await command(fx, 'translations:table').run({
      args: { table: 'posts' },
      flags: {},
      out,
    })) as { data: { file: string } }
    const folder = join(fx.basePath, 'database', 'migrations')
    expect(readFileSync(join(folder, result.data.file), 'utf8')).toContain('t.tenant()')
    const plain = await translationsApp({ hiddenTables: SIDE_TABLES })
    const global = (await command(plain, 'translations:table').run({
      args: { table: 'posts' },
      flags: {},
      out,
    })) as { data: { file: string } }
    expect(
      readFileSync(join(plain.basePath, 'database', 'migrations', global.data.file), 'utf8'),
    ).not.toContain('t.tenant()')
  })

  it('gives a global parent a per-tenant side table in a tenancy app, with a plain foreign key', async () => {
    const fx = await translationsApp({ tenancy: true, hiddenTables: SIDE_TABLES })
    const { out } = output()
    const result = (await command(fx, 'translations:table').run({
      args: { table: 'countries' },
      flags: {},
      out,
    })) as { data: { file: string } }
    const source = readFileSync(
      join(fx.basePath, 'database', 'migrations', result.data.file),
      'utf8',
    )
    expect(source).toContain('t.tenant()')
    expect(source).toContain("t.foreignId('country_id').constrained('countries')")
    // Without tenancy the same table stays global.
    const plain = await translationsApp({ hiddenTables: SIDE_TABLES })
    const global = (await command(plain, 'translations:table').run({
      args: { table: 'countries' },
      flags: {},
      out,
    })) as { data: { file: string } }
    expect(
      readFileSync(join(plain.basePath, 'database', 'migrations', global.data.file), 'utf8'),
    ).not.toContain('t.tenant(')
  })

  it('uses the app’s tenant column from config/tenancy.ts for a global parent', async () => {
    const fx = await translationsApp({
      tenancy: true,
      hiddenTables: SIDE_TABLES,
      tenancyFile: "export default { enabled: true, column: 'team_id' }\n",
    })
    const { out } = output()
    const result = (await command(fx, 'translations:table').run({
      args: { table: 'countries' },
      flags: {},
      out,
    })) as { data: { file: string } }
    expect(
      readFileSync(join(fx.basePath, 'database', 'migrations', result.data.file), 'utf8'),
    ).toContain("t.tenant('team_id')")
  })

  it('refuses bad, internal and unknown tables', async () => {
    const fx = await translationsApp()
    const { out } = output()
    const run = (table: unknown) =>
      command(fx, 'translations:table').run({ args: { table }, flags: {}, out })
    expect(await failure(run('Posts; drop'))).toContain('<table> must be')
    expect(await failure(run('users'))).toContain('framework or package table')
    expect(await failure(run('translation_overrides'))).toContain('framework or package table')
    expect(await failure(run('invoices'))).toContain('not in the schema')
  })
})

describe('translations:import, :export and :missing', () => {
  it('imports a file into the app or a tenant, all or nothing', async () => {
    const fx = await translationsApp({ tenancy: true })
    const { out, lines } = output()
    mkdirSync(join(fx.basePath, 'lang'), { recursive: true })
    writeFileSync(
      join(fx.basePath, 'lang', 'fr.json'),
      JSON.stringify({ locale: 'fr', messages: { 'nav.settings': 'Réglages' } }),
    )
    // --dry-run is the CLI's global flag: it reaches the command as globals.dryRun.
    const run = (file: string, { 'dry-run': dryRun, ...flags }: Record<string, unknown> = {}) =>
      command(fx, 'translations:import').run({
        args: { file },
        flags,
        globals: { dryRun: dryRun === true },
        out,
      })
    expect(command(fx, 'translations:import').supportsDryRun).toBe(true)
    await run('lang/fr.json', { 'dry-run': true })
    expect(await fx.as(undefined, (s) => s.t('nav.settings', {}, { locale: 'fr' }))).toBe(
      'Settings',
    )
    await run('lang/fr.json')
    expect(await fx.as(undefined, (s) => s.t('nav.settings', {}, { locale: 'fr' }))).toBe(
      'Réglages',
    )
    writeFileSync(
      join(fx.basePath, 'lang', 'fr-a.json'),
      JSON.stringify({ locale: 'fr', messages: { 'nav.settings': 'Réglages A' } }),
    )
    await run('lang/fr-a.json', { tenant: TENANT_A })
    expect(await fx.as(TENANT_A, (s) => s.t('nav.settings', {}, { locale: 'fr' }))).toBe(
      'Réglages A',
    )
    writeFileSync(
      join(fx.basePath, 'lang', 'bad.json'),
      JSON.stringify({
        locale: 'fr',
        messages: { 'nav.home': 'ok', 'invoices.created': 'no placeholder' },
      }),
    )
    await expect(run('lang/bad.json')).rejects.toMatchObject({
      code: 'translations_validation_failed',
    })
    expect(lines.some((line) => line.includes('messages.invoices.created'))).toBe(true)
    expect(await fx.as(undefined, (s) => s.t('nav.home', {}, { locale: 'fr' }))).toBe('Accueil')
    writeFileSync(join(fx.basePath, 'lang', 'broken.json'), '{ nope')
    expect(await failure(run('lang/broken.json'))).toContain('not valid JSON')
    writeFileSync(join(fx.basePath, 'lang', 'array.json'), '[]')
    expect(await failure(run('lang/array.json'))).toContain('must hold')
    expect(await failure(run('lang/none.json'))).toContain('is not a file')
    expect(await failure(run('../outside.json'))).toContain('inside the app folder')
    expect(await failure(run('lang/fr.json', { tenant: 'bad id!' }))).toContain('--tenant must be')
  })

  it('refuses a file larger than 5 MB and a symlink out of the app', async () => {
    const fx = await translationsApp()
    const { out } = output()
    writeFileSync(join(fx.basePath, 'big.json'), 'x'.repeat(5 * 1024 * 1024 + 1))
    const run = (file: string) =>
      command(fx, 'translations:import').run({ args: { file }, flags: {}, out })
    expect(await failure(run('big.json'))).toContain('larger than 5 MB')
    const outside = tempDir('translations-outside-')
    writeFileSync(join(outside, 'x.json'), '{}')
    let linked = true
    try {
      symlinkSync(outside, join(fx.basePath, 'link'), 'junction')
    } catch {
      linked = false
    }
    if (linked) {
      expect(await failure(run('link/x.json'))).toContain('inside the app folder')
      const exported = (out2: string) =>
        command(fx, 'translations:export').run({
          args: {},
          flags: { locale: 'fr', out: out2 },
          out,
        })
      expect(await failure(exported('link/new/x.json'))).toContain('inside the app folder')
      expect(existsSync(join(outside, 'new'))).toBe(false)
    }
    let fileLinked = true
    try {
      symlinkSync(join(outside, 'x.json'), join(fx.basePath, 'x-link.json'), 'file')
    } catch {
      fileLinked = false // Windows without the symlink privilege
    }
    if (fileLinked) expect(await failure(run('x-link.json'))).toContain('symbolic link')
    writeFileSync(
      join(fx.basePath, 'proto.json'),
      '{"locale":"fr","messages":{"__proto__":{"polluted":"x"}}}',
    )
    expect(await failure(run('proto.json'))).toContain('not valid JSON')
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
  })

  it('exports overrides or effective strings, never overwriting a file', async () => {
    const fx = await translationsApp()
    await fx.as(undefined, (s) => s.set('fr', 'nav.settings', 'Réglages'))
    const { out, lines } = output()
    const run = (flags: Record<string, unknown>) =>
      command(fx, 'translations:export').run({ args: {}, flags, out })
    const printed = (await run({ locale: 'fr' })) as { data: { messages: Record<string, string> } }
    expect(printed.data.messages).toEqual({ 'nav.settings': 'Réglages' })
    expect(lines.some((line) => line.includes('"nav.settings"'))).toBe(true)
    await run({ locale: 'fr', effective: true, out: 'lang/fr.json' })
    const file = JSON.parse(readFileSync(join(fx.basePath, 'lang', 'fr.json'), 'utf8')) as {
      messages: Record<string, string>
    }
    expect(file.messages['nav.home']).toBe('Accueil')
    expect(await failure(run({ locale: 'fr', out: 'lang/fr.json' }))).toContain('exists')
    expect(await failure(run({}))).toContain('--locale is required')
    expect(existsSync(join(fx.basePath, 'lang', 'fr.json'))).toBe(true)
  })

  it('lists missing keys', async () => {
    const fx = await translationsApp()
    const { out, lines } = output()
    const run = (flags: Record<string, unknown>) =>
      command(fx, 'translations:missing').run({ args: {}, flags, out })
    const result = (await run({ locale: 'fr' })) as { data: { missing: string[] } }
    expect(result.data.missing).toContain('nav.settings')
    expect(result.data.missing).not.toContain('nav.home')
    expect(lines.some((line) => line.includes('key(s) missing'))).toBe(true)
    const none = (await run({ locale: 'en' })) as { data: { missing: string[] } }
    expect(none.data.missing).toEqual([])
    expect(await failure(run({}))).toContain('--locale is required')
  })
})
