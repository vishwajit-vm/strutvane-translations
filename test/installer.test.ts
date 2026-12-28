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
