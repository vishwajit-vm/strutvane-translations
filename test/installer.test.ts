/**
 * The installer through the framework's real installer kit (staged, transactional writes), on a
 * skeleton-shaped app: what it writes, tenancy detection, idempotence, a clean uninstall, and that
 * the written migrations replay in the framework's sandbox.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { replayInSandbox } from '@strutvane/framework/database'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
import { excludeResource } from '../src/install/auth.ts'
import { packageTablesIn, TranslationsInstallError } from '../src/install/clash.ts'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_PATH,
  migrationSource,
  sideTableMigrationSource,
} from '../src/install/stubs.ts'
import installerDefault, { installer } from '../src/installer.ts'
import { resolveSettings } from '../src/settings.ts'
import { tempDir } from './helpers/app.ts'

const PROVIDERS = `// The service providers that run at boot.
import type { AnyProvider } from '@strutvane/framework'
import { AppServiceProvider } from '../app/providers/app.provider.ts'

const providers: readonly AnyProvider[] = [AppServiceProvider]

export default providers
`

const CONFIG_INDEX = `import type { ConfigFiles } from '@strutvane/framework'
import app from './app.ts'

export default { app } satisfies ConfigFiles
`

const TENANCY = (
  enabled: boolean,
  column = 'tenant_id',
): string => `// Teams are off. The installer writes \`enabled: true\` when you answer yes to teams.
/* enabled: true in a block comment too */
export default {
  enabled: ${enabled},
  column: '${column}',
}
`

function skeleton(tenancy?: boolean, column?: string): string {
  const root = tempDir('translations-install-')
  for (const dir of ['bootstrap', 'config', join('database', 'migrations')])
    mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'bootstrap', 'providers.ts'), PROVIDERS)
  writeFileSync(join(root, 'config', 'index.ts'), CONFIG_INDEX)
  if (tenancy !== undefined)
    writeFileSync(join(root, 'config', 'tenancy.ts'), TENANCY(tenancy, column))
  writeFileSync(join(root, '.env'), 'APP_NAME=Blog\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "blog", "private": true }\n')
  return root
}

const read = (root: string, path: string): string => readFileSync(join(root, path), 'utf8')

const AUTH_CONFIG = `export default {
  roles: {
    admin: { scope: 'global', permissions: ['*'] },
    member: { scope: 'global', permissions: ['*.viewAny', '*.view'] },
  },
  // Records no \`*\` pattern ever reaches.
  wildcardExclude: [
    'user',
    'auditEvent',
  ],
  newModelDefaults: 'inherit-role-patterns',
}
`

describe('installer', () => {
  it('writes config and migration and lists the provider and config, without env keys', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    expect(read(root, CONFIG_PATH)).toBe(CONFIG_SOURCE)
    expect(read(root, MIGRATION_PATH)).toContain("'translation_overrides'")
    expect(read(root, MIGRATION_PATH)).not.toContain('tenant_translation_overrides')
    expect(read(root, '.env')).toBe('APP_NAME=Blog\n')
    expect(read(root, 'bootstrap/providers.ts')).toContain(
      "import { TranslationsServiceProvider } from '@strutvane/translations/provider'",
    )
    expect(read(root, 'config/index.ts')).toContain("import translations from './translations.ts'")
    expect(installerDefault).toBe(installer)
  })

  it('the written config file holds valid settings', () => {
    const literal = /defineConfig\(\(\) => \(([\s\S]*)\)\)/.exec(CONFIG_SOURCE)?.[1] ?? ''
    // The config is plain data: evaluate the object literal as the framework would load it.
    const value: unknown = new Function(`return (${literal})`)()
    const settings = resolveSettings(value)
    expect(settings.locales).toEqual(['en'])
    expect(settings.path).toBe('/api/_translations')
  })

  it('detects tenancy from config/tenancy.ts, ignoring comments; an answer wins', async () => {
    const on = skeleton(true)
    await runInstaller(installer, { projectRoot: on })
    expect(read(on, MIGRATION_PATH)).toContain('tenant_translation_overrides')
    const off = skeleton(false)
    await runInstaller(installer, { projectRoot: off })
    expect(read(off, MIGRATION_PATH)).not.toContain('tenant_translation_overrides')
    const forced = skeleton(false)
    await runInstaller(installer, { projectRoot: forced, answers: { tenancy: true } })
    expect(read(forced, MIGRATION_PATH)).toContain('tenant_translation_overrides')
  })

  it('uses the app’s tenant column', async () => {
    const root = skeleton(true, 'team_id')
    await runInstaller(installer, { projectRoot: root })
    const replay = await replayInSandbox(join(root, 'database', 'migrations'), {
      timeoutMs: 60_000,
    })
    const table = replay.state.tables.find((t) => t.name === 'tenant_translation_overrides')
    expect(table?.columns.find((c) => c.tenant === true)?.name).toBe('team_id')
    expect(table?.indexes.find((i) => i.unique)?.columns).toEqual(['team_id', 'locale', 'key'])
    expect(() => migrationSource(true, "x'); drop")).toThrow(/lowercase column name/)
  })

  it('is idempotent and keeps the app’s own files', async () => {
    const root = skeleton()
    writeFileSync(join(root, CONFIG_PATH), '// mine\nexport default {}\n')
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, CONFIG_PATH)).toBe('// mine\nexport default {}\n')
    expect(await checkIdempotent(installer, { projectRoot: root })).toEqual([])
  })

  it('uninstalls the provider and config entry, and keeps files and data', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    expect(read(root, 'config/index.ts')).toBe(CONFIG_INDEX)
    expect(read(root, MIGRATION_PATH)).toContain("'translation_overrides'")
  })

  it.each([false, true])(
    'the written migrations replay in the framework sandbox, internal (tenancy %s)',
    async (tenancy) => {
      const root = skeleton(tenancy)
      await runInstaller(installer, { projectRoot: root })
      writeFileSync(
        join(root, 'database', 'migrations', '2026_01_01_000000_create_posts_table.ts'),
        `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) { schema.create('posts', (t) => { t.id()${tenancy ? '; t.tenant()' : ''}; t.string('title') }) },
  down(schema) { schema.dropIfExists('posts') },
})
`,
      )
      writeFileSync(
        join(root, 'database', 'migrations', '2026_12_29_000000_create_post_translations_table.ts'),
        sideTableMigrationSource({
          table: 'posts',
          sideTable: 'post_translations',
          foreignKey: 'post_id',
          keyKind: 'id',
          tenancy,
        }),
      )
      const replay = await replayInSandbox(join(root, 'database', 'migrations'), {
        timeoutMs: 60_000,
      })
      const overrides = replay.state.tables.find((t) => t.name === 'translation_overrides')
      const side = replay.state.tables.find((t) => t.name === 'post_translations')
      expect(overrides?.internal).toBe(true)
      expect(overrides?.columns.some((c) => c.tenant === true)).toBe(false)
      expect(side?.internal).toBe(true)
      expect(side?.columns.some((c) => c.tenant === true)).toBe(tenancy)
      expect(side?.columns.find((c) => c.name === 'post_id')?.references).toMatchObject({
        table: 'posts',
        onDelete: 'cascade',
        ...(tenancy ? { tenant: { column: 'tenant_id', parentColumn: 'tenant_id' } } : {}),
      })
      const tenantTable = replay.state.tables.find((t) => t.name === 'tenant_translation_overrides')
      expect(tenantTable === undefined).toBe(!tenancy)
    },
  )

  it('refuses unsafe names in a side-table spec', () => {
    const base = {
      table: 'posts',
      sideTable: 'post_translations',
      foreignKey: 'post_id',
      keyKind: 'id',
      tenancy: false,
    } as const
    expect(() => sideTableMigrationSource({ ...base, table: "posts'); drop" })).toThrow(
      /not a valid table name/,
    )
    expect(() => sideTableMigrationSource({ ...base, foreignKey: 'Post Id' })).toThrow(
      /not a valid column name/,
    )
    expect(
      sideTableMigrationSource({
        ...base,
        table: 'projects',
        foreignKey: 'project_id',
        keyKind: 'uuid',
      }),
    ).toContain("t.foreignUuid('project_id')")
    expect(sideTableMigrationSource({ ...base, tenancy: true, tenantColumn: 'team_id' })).toContain(
      "t.tenant('team_id')",
    )
  })
})

describe('installer: role wildcards (config/auth.ts)', () => {
  it('adds translations to wildcardExclude once, grants nothing, and keeps it on uninstall', async () => {
    const root = skeleton()
    writeFileSync(join(root, 'config', 'auth.ts'), AUTH_CONFIG)
    const result = await runInstaller(installer, { projectRoot: root })
    const auth = read(root, 'config/auth.ts')
    expect(auth).toContain("    'auditEvent',\n    'translations',\n  ],")
    // No role is granted either permission.
    expect(auth).not.toContain('translations.')
    expect(result.messages.map((m) => m.message).join('\n')).toContain(
      "Added 'translations' to wildcardExclude",
    )
    expect(await checkIdempotent(installer, { projectRoot: root })).toEqual([])
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, 'config/auth.ts')).toBe(auth)
  })

  it('prints the manual step for an auth config it does not recognise, or a missing one', async () => {
    const odd = skeleton()
    writeFileSync(join(odd, 'config', 'auth.ts'), 'export default makeAuth()\n')
    const oddRun = await runInstaller(installer, { projectRoot: odd })
    expect(read(odd, 'config/auth.ts')).toBe('export default makeAuth()\n')
    expect(oddRun.messages.filter((m) => m.level === 'warn').map((m) => m.message)).toEqual([
      "config/auth.ts has no single wildcardExclude list to edit. Add 'translations' to wildcardExclude in config/auth.ts, or a role with '*.update' can change app-wide strings.",
    ])
    const missing = skeleton()
    const missingRun = await runInstaller(installer, {
      projectRoot: missing,
      installedPackages: ['@strutvane/auth'],
    })
    expect(
      missingRun.messages.some((m) => m.level === 'warn' && m.message.includes('was not found')),
    ).toBe(true)
    const none = skeleton()
    const noneRun = await runInstaller(installer, { projectRoot: none })
    expect(noneRun.messages.some((m) => m.level === 'warn')).toBe(false)
  })

  it('edits only a single flat wildcardExclude list, in its own layout', () => {
    const edit = (source: string) => {
      const result = excludeResource(source, 'translations')
      return 'source' in result ? result.source : result.refused
    }
    expect(edit("wildcardExclude: ['user'],")).toBe("wildcardExclude: ['user', 'translations'],")
    expect(edit("wildcardExclude: ['user',],")).toBe("wildcardExclude: ['user', 'translations',],")
    expect(edit('wildcardExclude: [],')).toBe("wildcardExclude: ['translations'],")
    expect(edit('wildcardExclude: [\n  ],')).toBe("wildcardExclude: [\n    'translations',\n  ],")
    expect(edit("wildcardExclude: [\n  'user'\n],")).toBe(
      "wildcardExclude: [\n  'user',\n  'translations'\n],",
    )
    const done = 'wildcardExclude: ["translations"]'
    expect(edit(done)).toBe(done)
    expect(edit('roles: {}')).toBe('unknown_shape')
    expect(edit("a: { wildcardExclude: ['x'] }, b: { wildcardExclude: ['y'] }")).toBe(
      'unknown_shape',
    )
    expect(edit('wildcardExclude: [list[0]]')).toBe('unknown_shape')
  })

  it('edits the JSON-shaped config create-strutvane writes (quoted key)', () => {
    const json = `export default ${JSON.stringify({ roles: {}, wildcardExclude: ['user', 'auditEvent'] }, null, 2)}\n`
    const result = excludeResource(json, 'translations')
    expect('source' in result && result.source).toBe(
      'export default {\n  "roles": {},\n  "wildcardExclude": [\n    "user",\n    "auditEvent",\n    \'translations\'\n  ]\n}\n',
    )
  })

  it('reads code, not comments: a trailing comment stays valid, a commented list or name never counts', () => {
    const edit = (source: string) => {
      const result = excludeResource(source, 'translations')
      return 'source' in result ? result.source : result.refused
    }
    // A comment after the last item: the comma goes after the item, the new item after the comment.
    expect(edit("wildcardExclude: [\n  'user',\n  'session' // identity\n],")).toBe(
      "wildcardExclude: [\n  'user',\n  'session', // identity\n  'translations'\n],",
    )
    expect(edit("wildcardExclude: [\n  'user', /* a, b */\n],")).toBe(
      "wildcardExclude: [\n  'user', /* a, b */\n  'translations',\n],",
    )
    // A list in a comment is not the list.
    expect(edit("// wildcardExclude: ['user']\nwildcardExclude: EXCLUDES,")).toBe('unknown_shape')
    expect(edit("/* wildcardExclude: ['x'] */ wildcardExclude: ['user']")).toBe(
      "/* wildcardExclude: ['x'] */ wildcardExclude: ['user', 'translations']",
    )
    // A name in a comment is not listed.
    expect(edit("wildcardExclude: ['user' /* 'translations' later */]")).toBe(
      "wildcardExclude: ['user', 'translations' /* 'translations' later */]",
    )
    // A `//` inside a string is not a comment.
    expect(edit("note: 'http://x', wildcardExclude: ['user']")).toBe(
      "note: 'http://x', wildcardExclude: ['user', 'translations']",
    )
  })

  it("refuses when a role grants 'translations.*', which auth refuses for an excluded resource", async () => {
    const source =
      "roles: { ops: { permissions: ['translations.*'] } },\nwildcardExclude: ['user'],"
    expect(excludeResource(source, 'translations')).toEqual({ refused: 'action_wildcard' })
    // In a comment it doesn't count.
    expect(
      'source' in excludeResource(`// 'translations.*'\n${source.split('\n')[1]}`, 'translations'),
    ).toBe(true)
    const root = skeleton()
    writeFileSync(join(root, 'config', 'auth.ts'), source)
    const run = await runInstaller(installer, { projectRoot: root })
    expect(read(root, 'config/auth.ts')).toBe(source)
    expect(run.messages.find((m) => m.level === 'warn')?.message).toContain(
      "replace it with 'translations.view' and 'translations.update'",
    )
  })
})

describe('installer: table-name clash', () => {
  it('refuses, changing nothing, when the app already declares one of the tables', async () => {
    const root = skeleton()
    const theirs =
      "export default migration({ up(schema) { schema.create('translation_overrides', (t) => { t.id() }) } })\n"
    mkdirSync(join(root, 'database', 'migrations', 'old'), { recursive: true })
    writeFileSync(join(root, 'database', 'migrations', 'old', '2025_01_01_texts.ts'), theirs)
    // The installer kit wraps the installer's error; ours is its cause.
    const failed = await runInstaller(installer, { projectRoot: root }).catch((e: unknown) => e)
    expect((failed as Error).cause).toMatchObject({
      code: 'translations_table_clash',
      message: expect.stringContaining('database/migrations/old/2025_01_01_texts.ts'),
    })
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    expect(read(root, '.env')).toBe('APP_NAME=Blog\n')
  })

  it('names every clash, and finds models and raw SQL too', async () => {
    const root = skeleton()
    mkdirSync(join(root, 'app', 'models'), { recursive: true })
    writeFileSync(
      join(root, 'app', 'models', 'text.model.ts'),
      "export const Text = Model('tenant_translation_overrides')\n",
    )
    writeFileSync(
      join(root, 'database', 'migrations', '2025_01_02_raw.ts'),
      'db.execute(`CREATE TABLE IF NOT EXISTS "public"."translation_overrides" (id int)`)\n',
    )
    const failed = await runInstaller(installer, { projectRoot: root }).catch((e: unknown) => e)
    const error = (failed as Error).cause
    expect(error).toBeInstanceOf(TranslationsInstallError)
    expect((error as Error).message).toContain(
      'Also: "tenant_translation_overrides" in app/models/text.model.ts.',
    )
  })

  it('recognises declarations, not columns or other tables', () => {
    expect(packageTablesIn("schema.rename('legacy', 'translation_overrides')")).toEqual([
      'translation_overrides',
    ])
    expect(packageTablesIn('create table `tenant_translation_overrides` (')).toEqual([
      'tenant_translation_overrides',
    ])
    expect(packageTablesIn("t.string('translation_overrides')")).toEqual([])
    expect(packageTablesIn("schema.create('translations', (t) => {})")).toEqual([])
  })

  it('skips its own migration, so a second run still succeeds', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    const again = await runInstaller(installer, { projectRoot: root })
    expect(again.messages.some((m) => m.message.includes('needs the table'))).toBe(false)
  })
})

describe('installer: tenancy it can not read', () => {
  it.each([
    ['computed', "export default { enabled: process.env.TEAMS === 'on', column: 'tenant_id' }\n"],
    ['missing', "export default { column: 'tenant_id' }\n"],
    ['twice', 'export default { enabled: false, other: { enabled: true } }\n'],
    [
      'ternary',
      "export default {\n  enabled: true\n    ? process.env.TEAMS === 'on'\n    : false,\n}\n",
    ],
    ['operator', "export default { enabled: true && process.env.TEAMS === 'on' }\n"],
  ])('refuses a %s enabled without --tenancy / --no-tenancy, changing nothing', async (_, file) => {
    const root = skeleton()
    writeFileSync(join(root, 'config', 'tenancy.ts'), file)
    const failed = await runInstaller(installer, { projectRoot: root }).catch((e: unknown) => e)
    expect((failed as Error).cause).toMatchObject({
      code: 'translations_tenancy_unknown',
      message: expect.stringContaining('--tenancy or --no-tenancy'),
    })
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    const answered = await runInstaller(installer, {
      projectRoot: root,
      answers: { tenancy: true },
    })
    expect(answered.committed).toBe(true)
    expect(read(root, MIGRATION_PATH)).toContain('tenant_translation_overrides')
  })

  it('reads a quoted literal key and needs no answer once the migration exists', async () => {
    const root = skeleton()
    writeFileSync(
      join(root, 'config', 'tenancy.ts'),
      'export default {\n  column: \'tenant_id\',\n  "enabled": true\n}\n',
    )
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, MIGRATION_PATH)).toContain('tenant_translation_overrides')
    writeFileSync(join(root, 'config', 'tenancy.ts'), 'export default { enabled: on() }\n')
    await expect(runInstaller(installer, { projectRoot: root })).resolves.toBeDefined()
  })
})
