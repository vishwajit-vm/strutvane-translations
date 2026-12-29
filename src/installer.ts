/**
 * `@strutvane/translations/installer`: what `node strut install:translations` (and
 * `node strut add translations`) does to an app. Declared in package.json `strutvane.installer`.
 *
 * Install:
 * 0. refuses (and changes nothing) when the app already declares `translation_overrides` or
 *    `tenant_translation_overrides` (`install/clash.ts`), or when tenancy can't be read (below);
 * 1. writes `config/translations.ts` (never overwriting yours);
 * 2. writes the override-tables migration (fixed name: installing twice never makes a second
 *    copy), with the tenant table when the app has tenancy: `--tenancy` / `--no-tenancy`, else a
 *    literal `enabled: true` / `enabled: false` in `config/tenancy.ts` (no file: off). Anything
 *    else there (a computed `enabled`, or none) needs the flag (RFC-0029 §2.3): guessing wrong
 *    would put every team's overrides in one table;
 * 3. lists `TranslationsServiceProvider` in `bootstrap/providers.ts` and `translations` in
 *    `config/index.ts` (the devkit's `AppPatcher`: a file it doesn't recognise is left alone and
 *    the lines to add are printed);
 * 4. when the app has `config/auth.ts` (`@strutvane/auth`), adds `'translations'` to its
 *    `wildcardExclude`, so no role wildcard reaches the admin permissions (an app-wide override
 *    changes text for every team); it grants no role either permission (`install/auth.ts`).
 *
 * No `.env` keys. Every step is idempotent and independent of other packages, so the install
 * order never changes the result (ECOSYSTEM rule 3).
 *
 * Uninstall removes the provider and the config-index entry, and keeps the config file, the
 * migrations, the tables (dropping data is a migration's decision, never a side effect) and the
 * `wildcardExclude` entry (removing it would widen what wildcard roles reach).
 *
 * @module
 */
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import { excludeResource } from './install/auth.ts'
import { assertNoTableClash, TranslationsInstallError } from './install/clash.ts'
import { CONFIG_PATH, CONFIG_SOURCE, MIGRATION_PATH, migrationSource } from './install/stubs.ts'

const PROVIDER = {
  specifier: '@strutvane/translations/provider',
  name: 'TranslationsServiceProvider',
}
const CONFIG = { specifier: './translations.ts', name: 'translations' }
const AUTH_CONFIG = 'config/auth.ts'
/** The resource of the default permissions (`translations.view`, `translations.update`). */
const RESOURCE = 'translations'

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
    // First, before anything is written: a clash or an unreadable tenancy refuses the whole install.
    await assertNoTableClash(ctx.projectRoot, [MIGRATION_PATH])
    const needsMigration = !(await ctx.fs.exists(MIGRATION_PATH))
    const tenancy = needsMigration ? await tenancyOf(ctx) : undefined
    if (await ctx.fs.exists(CONFIG_PATH)) ctx.log.info(`${CONFIG_PATH} exists; kept as it is.`)
    else await ctx.fs.write(CONFIG_PATH, CONFIG_SOURCE)
    if (tenancy !== undefined) {
      const { on, column } = tenancy
      await ctx.fs.write(MIGRATION_PATH, migrationSource(on, column))
      ctx.log.info(
        on
          ? `Tenancy is on: teams get their own overrides (tenant column ${column}, row-level security on PostgreSQL).`
          : 'Tenancy is off: overrides are app-wide. If the app has teams, run install:translations --tenancy before migrating.',
      )
    }
    await ctx.app.addProvider(PROVIDER)
    await ctx.app.addConfig(CONFIG)
    ctx.log.info('Run `node strut migrate` to create the override tables.')
    ctx.log.info(
      'List languages in config/translations.ts, grant translations.view / translations.update by exact name in your permission provider, and make a table translatable with `node strut translations:table <table>`.',
    )
    await excludeFromWildcards(ctx)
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
 * An app-wide override changes text for every team: keep role wildcards away from it by adding the
 * resource to auth's `wildcardExclude` (when the app has `config/auth.ts`).
 */
async function excludeFromWildcards(ctx: DevkitInstallContext): Promise<void> {
  const manual = `Add '${RESOURCE}' to wildcardExclude in ${AUTH_CONFIG}, or a role with '*.update' can change app-wide strings.`
  if (!(await ctx.fs.exists(AUTH_CONFIG))) {
    if (ctx.has('@strutvane/auth')) ctx.log.warn(`${AUTH_CONFIG} was not found. ${manual}`)
    return
  }
  const source = await ctx.fs.read(AUTH_CONFIG)
  const result = excludeResource(source, RESOURCE)
  if ('refused' in result) {
    ctx.log.warn(
      result.refused === 'action_wildcard'
        ? `${AUTH_CONFIG} grants '${RESOURCE}.*', which auth refuses for an excluded resource: replace it with '${RESOURCE}.view' and '${RESOURCE}.update', then add '${RESOURCE}' to wildcardExclude.`
        : `${AUTH_CONFIG} has no single wildcardExclude list to edit. ${manual}`,
    )
    return
  }
  if (result.source === source) return
  await ctx.fs.write(AUTH_CONFIG, result.source, { overwrite: true })
  ctx.log.info(
    `Added '${RESOURCE}' to wildcardExclude in ${AUTH_CONFIG}: no role wildcard reaches the translation permissions; grant them by exact name.`,
  )
}

/**
 * Does the app use tenancy, and with which column? An explicit answer (`--tenancy` /
 * `--no-tenancy`) wins; otherwise a literal `enabled: true` / `enabled: false` in
 * `config/tenancy.ts` (no file: off), and its `column` (default `tenant_id`). Comments are ignored:
 * the skeleton's own comment mentions `enabled: true` in prose.
 *
 * @throws TranslationsInstallError `translations_tenancy_unknown` when the file exists but its
 *   `enabled` is computed or missing and no flag was given
 */
async function tenancyOf(
  ctx: DevkitInstallContext,
): Promise<{ readonly on: boolean; readonly column: string }> {
  const exists = await ctx.fs.exists('config/tenancy.ts')
  const code = exists
    ? (await ctx.fs.read('config/tenancy.ts'))
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"])\/\/.*$/gm, '$1')
    : ''
  const column = /\bcolumn\s*:\s*['"]([a-z][a-z0-9_]{0,62})['"]/.exec(code)?.[1] ?? 'tenant_id'
  const answer = ctx.answers['tenancy']
  if (typeof answer === 'boolean') return { on: answer, column }
  if (!exists) return { on: false, column }
  // The literal must end the value: `enabled: true ? a : b` (on any line) is computed, not true.
  const literal = /(?:\benabled\b|(["'])enabled\1)\s*:\s*(true|false)\s*(?:[,}]|$)/.exec(code)
  const written = /(?:\benabled\b|(["'])enabled\1)\s*:/.test(code)
  if (literal !== null && [...code.matchAll(/(?:\benabled\b|(["'])enabled\1)\s*:/g)].length === 1)
    return { on: literal[2] === 'true', column }
  throw new TranslationsInstallError(
    'translations_tenancy_unknown',
    written
      ? 'install:translations can not tell whether tenancy is on: config/tenancy.ts computes enabled. Run it again with --tenancy or --no-tenancy; nothing was changed.'
      : 'install:translations can not tell whether tenancy is on: config/tenancy.ts has no enabled setting. Run it again with --tenancy or --no-tenancy; nothing was changed.',
  )
}
