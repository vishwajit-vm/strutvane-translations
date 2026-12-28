/**
 * `@strutvane/translations/installer`: what `node strut install:translations` (and
 * `node strut add translations`) does to an app. Declared in package.json `strutvane.installer`.
 *
 * Install:
 * 1. writes `config/translations.ts` (never overwriting yours);
 * 2. writes the override-tables migration (fixed name: installing twice never makes a second
 *    copy), with the tenant table when the app has tenancy (`--tenancy` / `--no-tenancy`, else
 *    `config/tenancy.ts` saying `enabled: true`);
 * 3. lists `TranslationsServiceProvider` in `bootstrap/providers.ts` and `translations` in
 *    `config/index.ts` (the devkit's `AppPatcher`: a file it doesn't recognise is left alone and
 *    the lines to add are printed).
 *
 * No `.env` keys. Every step is idempotent and independent of other packages, so the install
 * order never changes the result (ECOSYSTEM rule 3).
 *
 * Uninstall removes the provider and the config-index entry, and keeps the config file, the
 * migrations and the tables (dropping data is a migration's decision, never a side effect).
 *
 * @module
 */
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import { CONFIG_PATH, CONFIG_SOURCE, MIGRATION_PATH, migrationSource } from './install/stubs.ts'

const PROVIDER = {
  specifier: '@strutvane/translations/provider',
  name: 'TranslationsServiceProvider',
}
const CONFIG = { specifier: './translations.ts', name: 'translations' }

/**
 * The installer (see the module docs).
 *
 * @example
 * await runInstaller(installer, { projectRoot: '/srv/shop', answers: { tenancy: true } })
 */
export const installer: DevkitInstaller = {
  name: '@strutvane/translations',
  description: 'Translations: config, override tables migration and provider',
  async install(ctx: DevkitInstallContext): Promise<void> {
    if (await ctx.fs.exists(CONFIG_PATH)) ctx.log.info(`${CONFIG_PATH} exists; kept as it is.`)
    else await ctx.fs.write(CONFIG_PATH, CONFIG_SOURCE)
    if (!(await ctx.fs.exists(MIGRATION_PATH))) {
      const { tenancy, column } = await tenancyOf(ctx)
      await ctx.fs.write(MIGRATION_PATH, migrationSource(tenancy, column))
      ctx.log.info(
        tenancy
          ? `Tenancy is on: teams get their own overrides (tenant column ${column}, row-level security on PostgreSQL).`
          : 'Tenancy is off: overrides are app-wide. If the app has teams, run install:translations --tenancy before migrating.',
      )
    }
    await ctx.app.addProvider(PROVIDER)
    await ctx.app.addConfig(CONFIG)
    ctx.log.info('Run `node strut migrate` to create the override tables.')
    ctx.log.info(
      'List languages in config/translations.ts, grant translations.view / translations.update in your permission provider, and make a table translatable with `node strut translations:table <table>`.',
    )
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await ctx.app.removeProvider(PROVIDER)
    await ctx.app.removeConfig(CONFIG)
    ctx.log.info(
      `Kept ${CONFIG_PATH}, the migrations and the tables. Remove them yourself if you no longer need them.`,
    )
  },
}

export default installer

/**
 * Does the app use tenancy, and with which column? An explicit answer wins; otherwise
 * `config/tenancy.ts` saying `enabled: true`, and its `column` (default `tenant_id`). Comments are
 * ignored: the skeleton's own comment mentions `enabled: true` in prose.
 */
async function tenancyOf(
  ctx: DevkitInstallContext,
): Promise<{ readonly tenancy: boolean; readonly column: string }> {
  const exists = await ctx.fs.exists('config/tenancy.ts')
  const code = exists
    ? (await ctx.fs.read('config/tenancy.ts'))
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"])\/\/.*$/gm, '$1')
    : ''
  const column = /\bcolumn\s*:\s*['"]([a-z][a-z0-9_]{0,62})['"]/.exec(code)?.[1] ?? 'tenant_id'
  const answer = ctx.answers['tenancy']
  const tenancy = typeof answer === 'boolean' ? answer : /\benabled\s*:\s*true\b/.test(code)
  return { tenancy, column }
}
