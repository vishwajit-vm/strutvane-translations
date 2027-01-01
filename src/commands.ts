/**
 * The console commands (RFC §3.2, §6):
 *
 * - `translations:table <table>` writes the side-table migration of a translatable table, the way
 *   `queue:table` writes the queue tables: it reads the app's schema snapshot for the parent's key
 *   type and tenant column (in a tenancy app the side table is per tenant, a global parent's
 *   too), never overwrites a file, and does nothing when a
 *   `create_<side>_table` migration already exists. It refuses a side table that already exists
 *   in the schema without that migration (an app table of the same name) and, for a configured
 *   table, a listed field that is not a `string` or `text` column.
 * - `translations:import <file> [--tenant=] [--replace] [--dry-run]` and
 *   `translations:export --locale= [--tenant=] [--effective] [--out=]` read and write flat JSON
 *   files. Files must lie inside the app folder (no `..`, no symlink out of it), at most
 *   {@link MAX_FILE_BYTES}; an export never overwrites a file.
 * - `translations:missing --locale= [--tenant=]` lists keys a locale still lacks.
 *
 * With `--tenant`, the work runs inside that tenant (its own overrides); without, the app's.
 *
 * @module
 */
import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AnyCommand } from '@strutvane/framework/console'
import { defineCommand } from '@strutvane/framework/console'
import { runWithTenant } from '@strutvane/framework/database'
import { isTranslationsError, TranslationsError } from './errors.ts'
import { sideTableMigrationSource } from './install/stubs.ts'
import { isInternalTable, sideTableFor, TABLE_NAME } from './names.ts'
import { columnsOf } from './orm.ts'
import type { TranslationService } from './service.ts'
import type { TranslationsSettings } from './settings.ts'

/** The largest file `translations:import` reads. */
export const MAX_FILE_BYTES: number = 5 * 1024 * 1024

const TENANT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

/**
 * What the commands need from the app.
 *
 * @example
 * translationCommands({ basePath: app.basePath, settings: () => settings, service: () => service, now: Date.now, run: (work) => app.run(work) })
 */
export interface CommandOptions {
  readonly basePath: string
  readonly settings: () => TranslationsSettings
  readonly service: () => TranslationService
  readonly now: () => number
  /** Runs `work` inside the app's scope (its connection and schema). */
  readonly run: <T>(work: () => Promise<T>) => Promise<T>
  /** Whether the app uses tenancy, and its tenant column, read like the runtime. */
  readonly tenancy: () => { readonly on: boolean; readonly column: string }
}

/**
 * The four commands.
 *
 * @example
 * for (const command of translationCommands(options)) app.addCommand(command)
 */
export function translationCommands(options: CommandOptions): readonly AnyCommand[] {
  return [
    tableCommand(options),
    importCommand(options),
    exportCommand(options),
    missingCommand(options),
  ]
}

function tableCommand(options: CommandOptions): AnyCommand {
  return defineCommand({
    name: 'translations:table',
    description: 'Write the side-table migration that makes a table translatable',
    details:
      'Reads the table from the schema (run node strut migrate first), writes database/migrations/<now>_create_<side>_table.ts, and prints the config line to add.',
    args: { table: { required: true, description: 'The table to translate, such as posts' } },
    examples: ['node strut translations:table posts'],
    async run(ctx) {
      const table = ctx.args.table
      if (typeof table !== 'string' || !TABLE_NAME.test(table))
        throw usage('<table> must be a table name (lowercase, digits, _)', 'translations:table')
      if (isInternalTable(table))
        throw usage(
          `${table} is a framework or package table; its own package owns it.`,
          'translations:table',
        )
      const configured = Object.hasOwn(options.settings().models, table)
        ? options.settings().models[table]
        : undefined
      const side =
        configured === undefined
          ? sideTableFor(table)
          : { table: configured.sideTable, foreignKey: configured.foreignKey }
      const facts = await options.run(async () => ({
        parent: columnsOf(table),
        side: columnsOf(side.table),
      }))
      if (facts.parent === undefined)
        throw usage(
          `The table ${table} is not in the schema: create it and run node strut migrate first.`,
          'translations:table',
        )
      const key = facts.parent.get('id')?.kind
      if (key !== 'id' && key !== 'uuid')
        throw usage(
          `${table} needs an id primary key (t.id() or t.uuid('id').primary()) to be translated.`,
          'translations:table',
        )
      if (configured !== undefined) {
        const wrong = configured.fields.find((field) => {
          const kind = facts.parent?.get(field)?.kind
          return kind !== 'string' && kind !== 'text'
        })
        if (wrong !== undefined)
          throw usage(
            `${table}.${wrong} is not a string or text column; only those can be translated. Remove it from models.${table}.fields in config/translations.ts.`,
            'translations:table',
          )
      }
      // In a tenancy app every side table is per tenant (RFC §3.2), even for a global parent
      // (`countries`): a global side table would let any team with `update` on a shared row change
      // what every team reads. The parent's own tenant column wins (the builder then makes the
      // foreign key composite); a global parent gets the app's column and a plain foreign key.
      const parentTenant = [...facts.parent.entries()].find(
        ([, column]) => column.tenant === true,
      )?.[0]
      const tenancy = options.tenancy()
      const tenantColumn = parentTenant ?? (tenancy.on ? tenancy.column : undefined)
      const folder = join(options.basePath, 'database', 'migrations')
      await mkdir(folder, { recursive: true })
      const suffix = `_create_${side.table}_table.ts`
      const existing = (await readdir(folder)).find((file) => file.endsWith(suffix))
      if (existing !== undefined) {
        // Only a migration this command wrote counts as done; an app's own (an earlier setup) is
        // refused, so the package never adopts a table whose shape and tenancy it didn't check.
        const text = await readFile(join(folder, existing), 'utf8')
        if (!text.includes(`written by node strut translations:table ${table}.`))
          throw usage(
            `database/migrations/${existing} creates ${side.table}, but this package did not write it. Set models.${table}.table to another name in config/translations.ts, or remove that migration.`,
            'translations:table',
          )
        ctx.out.info(`database/migrations/${existing} exists; kept as it is.`)
        return { data: { written: false, file: existing } }
      }
      if (facts.side !== undefined)
        throw usage(
          `The table ${side.table} already exists in the schema, and no create_${side.table}_table migration of this package made it. Set models.${table}.table to another name in config/translations.ts, or rename the app's table.`,
          'translations:table',
        )
      const file = `${stamp(options.now())}${suffix}`
      const source = sideTableMigrationSource({
        table,
        sideTable: side.table,
        foreignKey: side.foreignKey,
        keyKind: key,
        tenancy: tenantColumn !== undefined,
        ...(tenantColumn === undefined ? {} : { tenantColumn }),
      })
      await writeFile(join(folder, file), source, { flag: 'wx' })
      ctx.out.success(`Wrote database/migrations/${file}. Run node strut migrate.`)
      if (configured === undefined)
        ctx.out.info(
          `Add ${table}: { fields: ['title'] } (its text columns) under models in config/translations.ts.`,
        )
      ctx.out.info(
        `To filter with whereTranslation, add to the ${table} model: translations() { return this.hasMany(${modelOf(side.table)}, '${side.foreignKey}') }`,
      )
      return { data: { written: true, file } }
    },
  })
}

function importCommand(options: CommandOptions): AnyCommand {
  return defineCommand({
    name: 'translations:import',
    description: 'Import UI string overrides from a flat JSON file',
    details:
      'The file is { "locale": "fr", "messages": { "some.key": "Text" } }. Every entry is validated; nothing is written if one fails.',
    args: { file: { required: true, description: 'The JSON file, inside the app folder' } },
    // --dry-run (validate only) is the CLI's global flag. Declaring it here too shadowed the
    // global, and framework 0.6.2+ refuses --dry-run for a command that doesn't say it supports
    // it (dry_run_unsupported), so `--dry-run` never reached the command.
    supportsDryRun: true,
    flags: {
      tenant: { type: 'string', description: "Import into this tenant's overrides" },
      replace: { type: 'boolean', description: "Remove the scope's other overrides of the locale" },
    },
    examples: [
      'node strut translations:import lang/fr.json',
      'node strut translations:import lang/fr.json --tenant=acme --dry-run',
    ],
    async run(ctx) {
      const file = ctx.args.file
      if (typeof file !== 'string') throw usage('<file> is required', 'translations:import')
      const path = await insideApp(options.basePath, file, 'translations:import')
      const info = await stat(path).catch(() => undefined)
      if (info === undefined || !info.isFile())
        throw usage(`${file} is not a file.`, 'translations:import')
      if (info.size > MAX_FILE_BYTES)
        throw usage(
          `${file} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`,
          'translations:import',
        )
      let parsed: unknown
      try {
        parsed = parseJsonFile(await readFile(path, 'utf8'))
      } catch {
        throw usage(`${file} is not valid JSON.`, 'translations:import')
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
        throw usage(`${file} must hold { "locale": …, "messages": { … } }.`, 'translations:import')
      const body = parsed as Readonly<Record<string, unknown>>
      const result = await scoped(options, ctx.flags.tenant, (scope) =>
        options.service().strings.import(
          { locale: body['locale'], messages: body['messages'] },
          {
            scope,
            mode: ctx.flags.replace === true ? 'replace' : 'merge',
            dryRun: ctx.globals.dryRun === true,
          },
        ),
      ).catch((error: unknown) => {
        if (isTranslationsError(error) && error.issues.length > 0)
          for (const item of error.issues)
            ctx.out.warn(`${item.field || '(file)'}: ${item.message}`)
        throw error
      })
      ctx.out.success(
        `${result.dryRun ? 'Checked' : 'Imported'} ${result.written} string(s) for ${result.locale} (${result.scope})${result.removed > 0 ? `, removed ${result.removed}` : ''}.`,
      )
      return { data: result }
    },
  })
}

function exportCommand(options: CommandOptions): AnyCommand {
  return defineCommand({
    name: 'translations:export',
    description: 'Export UI string overrides to a flat JSON file',
    details:
      'Without --effective, only the stored overrides; with it, every bundle key as resolved.',
    flags: {
      locale: { type: 'string', description: 'The locale, such as fr' },
      tenant: { type: 'string', description: "Export this tenant's overrides" },
      effective: { type: 'boolean', description: 'Every key as resolved, not only overrides' },
      out: { type: 'string', description: 'Write to this file (inside the app folder)' },
    },
    examples: ['node strut translations:export --locale=fr --out=lang/fr.json'],
    async run(ctx) {
      const locale = ctx.flags.locale
      if (typeof locale !== 'string') throw usage('--locale is required', 'translations:export')
      const file = await scoped(options, ctx.flags.tenant, (scope) =>
        options
          .service()
          .strings.export(locale, { scope, effective: ctx.flags.effective === true }),
      )
      const text = `${JSON.stringify({ locale: file.locale, messages: file.messages }, null, 2)}\n`
      const out = ctx.flags.out
      if (typeof out === 'string') {
        const path = await insideApp(options.basePath, out, 'translations:export')
        await mkdir(dirname(path), { recursive: true })
        // Checked again once the folders exist: one may have been swapped for a link meanwhile.
        if (
          !isInside(
            await realpath(options.basePath),
            join(await realpath(dirname(path)), basename(path)),
          )
        )
          throw usage(`${out} must be a file inside the app folder.`, 'translations:export')
        await writeFile(path, text, { flag: 'wx' }).catch((error: unknown) => {
          if ((error as { readonly code?: unknown }).code === 'EEXIST')
            throw usage(`${out} exists; choose another file.`, 'translations:export')
          throw error
        })
        ctx.out.success(`Wrote ${Object.keys(file.messages).length} string(s) to ${out}.`)
      } else ctx.out.raw(text)
      return { data: file }
    },
  })
}

function missingCommand(options: CommandOptions): AnyCommand {
  return defineCommand({
    name: 'translations:missing',
    description: 'List the keys a locale still lacks',
    flags: {
      locale: { type: 'string', description: 'The locale, such as pt-BR' },
      tenant: { type: 'string', description: "Count this tenant's overrides too" },
    },
    examples: ['node strut translations:missing --locale=pt-BR'],
    async run(ctx) {
      const locale = ctx.flags.locale
      if (typeof locale !== 'string') throw usage('--locale is required', 'translations:missing')
      const keys = await scoped(options, ctx.flags.tenant, () =>
        options.service().strings.missing(locale),
      )
      if (keys.length === 0) ctx.out.success(`Nothing is missing for ${locale}.`)
      else {
        for (const key of keys) ctx.out.line(key)
        ctx.out.info(`${keys.length} key(s) missing.`)
      }
      return { data: { locale, missing: keys } }
    },
  })
}

/** Run `work` in the app, inside `--tenant` when given (that tenant's overrides). */
function scoped<T>(
  options: CommandOptions,
  tenant: unknown,
  work: (scope: 'app' | 'tenant') => Promise<T>,
): Promise<T> {
  if (tenant === undefined) return options.run(() => work('app'))
  if (typeof tenant !== 'string' || !TENANT_ID.test(tenant))
    return Promise.reject(
      usage('--tenant must be a tenant id (letters, digits, _ and -)', 'translations'),
    )
  return options.run(() => runWithTenant(tenant, () => work('tenant')))
}

/**
 * A path inside the app folder, or a usage error. The deepest folder that exists is resolved
 * (symlinks followed) before the check, so a linked folder can't lead outside; the file itself
 * must not be a symbolic link.
 */
async function insideApp(basePath: string, file: string, command: string): Promise<string> {
  const root = await realpath(basePath)
  const target = resolve(root, file)
  const missing: string[] = [basename(target)]
  let folder = dirname(target)
  let real: string | undefined
  while (real === undefined) {
    real = await realpath(folder).catch(() => undefined)
    if (real !== undefined) break
    const up = dirname(folder)
    if (up === folder) throw usage(`${file} must be a file inside the app folder.`, command)
    missing.unshift(basename(folder))
    folder = up
  }
  const full = join(real, ...missing)
  if (!isInside(root, full)) throw usage(`${file} must be a file inside the app folder.`, command)
  const link = await lstat(full).catch(() => undefined)
  if (link?.isSymbolicLink() === true)
    throw usage(`${file} is a symbolic link; name the file itself.`, command)
  return full
}

/** Is `path` strictly inside `root`? */
function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** `JSON.parse`, refusing prototype keys (a file is outside input). */
function parseJsonFile(text: string): unknown {
  return JSON.parse(text, (key: string, value: unknown) => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      throw new SyntaxError('prototype key')
    return value
  })
}

function modelOf(sideTable: string): string {
  return sideTable
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

/** `YYYY_MM_DD_HHMMSS` in UTC, the framework's migration file prefix. */
function stamp(ms: number): string {
  const date = new Date(ms)
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${date.getUTCFullYear()}_${two(date.getUTCMonth() + 1)}_${two(date.getUTCDate())}_${two(date.getUTCHours())}${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}`
}

function usage(message: string, command: string): TranslationsError {
  return new TranslationsError('translations_invalid_config', {
    message,
    hint: `See node strut ${command} --help.`,
  })
}
