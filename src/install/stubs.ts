/**
 * The files the translations package writes into an app: `config/translations.ts` and the
 * override-tables migration (installer), and one side-table migration per translatable table
 * (`node strut translations:table`). The app owns them afterwards (the Laravel way).
 *
 * The override migration's file name carries a fixed timestamp, so installing twice (or in any
 * order with other packages) never creates a second copy.
 *
 * @module
 */
import { FIELD_NAME, TABLE_NAME } from '../names.ts'

/** Where the installer writes the config file, relative to the app root. */
export const CONFIG_PATH = 'config/translations.ts'

/** The override migration's file name (without folder). */
export const MIGRATION_FILE_NAME = '2026_12_28_000000_create_translation_overrides_table.ts'

/** Where the installer writes the override migration, relative to the app root. */
export const MIGRATION_PATH: string = `database/migrations/${MIGRATION_FILE_NAME}`

/**
 * The config file's source: plain data, so it can be cached with `node strut config:cache`.
 *
 * @example
 * await fs.write(CONFIG_PATH, CONFIG_SOURCE)
 */
export const CONFIG_SOURCE: string = `// Translations (@strutvane/translations): database-backed UI strings and translated model fields.
// Every value has a safe default; delete what you don't change.
//
// Who may edit strings: the permissions below, checked by your app's PermissionProvider (nobody
// may until it says so). Who may translate a record: update on that record under its own policy.
import { defineConfig } from '@strutvane/framework'

export default defineConfig(() => ({
  /** Languages people may translate into; must include fallbackLocale. For example ['en', 'fr', 'pt-BR']. */
  locales: ['en'],
  /** The source language: the code catalogs and your model columns are written in it. */
  fallbackLocale: 'en',
  /**
   * Translatable tables and their text columns, for example posts: { fields: ['title', 'body'] }.
   * Each needs its side table: node strut translations:table posts, then node strut migrate.
   */
  models: {},
  /** The locale bundle (GET /api/_translations/bundle): public, and which key prefixes it serves. */
  bundle: { public: true, include: ['*'] },
  /** Key prefixes whose texts may use <b> <strong> <i> <em> <code> <br> (no attributes). */
  html: [],
  /** The longest UI string and the longest translated field, in characters. */
  maxValueLength: 2000,
  maxFieldLength: 10000,
  /** The most keys one import file may hold. */
  maxImportKeys: 5000,
  /** Seconds overrides stay cached (0 turns the cache off). */
  cacheTtl: 300,
  /** The permissions your PermissionProvider grants to read and to change strings. */
  permissions: { view: 'translations.view', update: 'translations.update' },
  /** Where the JSON API is served (its last segment starts with _ so it never meets a resource). */
  path: '/api/_translations',
}))
`

const TENANT_COLUMN = /^[a-z][a-z0-9_]{0,62}$/

function tenantLine(tenancy: boolean, column: string, indent: string): string {
  if (!TENANT_COLUMN.test(column))
    throw new TypeError('The tenant column must be a lowercase column name, such as tenant_id.')
  if (!tenancy) return ''
  return `${indent}t.tenant(${column === 'tenant_id' ? '' : `'${column}'`})\n`
}

/**
 * The override migration's source. `translation_overrides` holds app-wide overrides; with tenancy
 * on, `tenant_translation_overrides` gets the tenant column, so the ORM pins the tenant on every
 * statement, its unique index is per tenant, and PostgreSQL enables row-level security for it
 * (ADR-0007).
 *
 * @example
 * await fs.write(MIGRATION_PATH, migrationSource(true))
 */
export function migrationSource(tenancy: boolean, column = 'tenant_id'): string {
  const tenantTable = tenancy
    ? `
    // A team's own overrides. t.tenant() scopes it: the ORM pins the tenant on every statement,
    // the unique index is per team, and on PostgreSQL row-level security is the second lock.
    schema.create(
      'tenant_translation_overrides',
      (t) => {
        t.id()
${tenantLine(true, column, '        ')}        t.string('locale', 35)
        t.string('key', 128)
        t.text('value')
        t.string('updated_by', 128).nullable()
        t.timestamps()
        t.unique(['locale', 'key'], 'tenant_tr_overrides_locale_key_unique')
      },
      { internal: true },
    )
`
    : ''
  return `import { migration } from '@strutvane/framework/schema'

// @strutvane/translations: overrides of the UI strings in your message catalogs, per locale. Only
// texts someone changed are stored; everything else comes from the code catalogs.
// { internal: true }: no generated API or screen; overrides are validated and written only
// through @strutvane/translations.
export default migration({
  up(schema) {
    // App-wide overrides.
    schema.create(
      'translation_overrides',
      (t) => {
        t.id()
        t.string('locale', 35)
        t.string('key', 128)
        t.text('value')
        t.string('updated_by', 128).nullable()
        t.timestamps()
        t.unique(['locale', 'key'], 'tr_overrides_locale_key_unique')
      },
      { global: true, internal: true },
    )
${tenantTable}  },
  down(schema) {
${tenancy ? "    schema.dropIfExists('tenant_translation_overrides')\n" : ''}    schema.dropIfExists('translation_overrides')
  },
})
`
}

/**
 * What a side-table migration is generated from.
 *
 * @example
 * const spec: SideTableSpec = { table: 'posts', sideTable: 'post_translations', foreignKey: 'post_id', keyKind: 'id', tenancy: false }
 */
export interface SideTableSpec {
  readonly table: string
  readonly sideTable: string
  readonly foreignKey: string
  /** The parent's primary key: `t.id()` or `t.uuid('id').primary()`. */
  readonly keyKind: 'id' | 'uuid'
  readonly tenancy: boolean
  readonly tenantColumn?: string
}

/**
 * A side-table migration's source: one row per (record, locale, field), cascading on the record's
 * delete. Between tenant tables the schema builder makes the key composite `(tenant, key)`, so the
 * database itself refuses a translation of another team's record.
 *
 * @example
 * sideTableMigrationSource({ table: 'posts', sideTable: 'post_translations', foreignKey: 'post_id', keyKind: 'id', tenancy: false })
 */
export function sideTableMigrationSource(spec: SideTableSpec): string {
  for (const name of [spec.table, spec.sideTable])
    if (!TABLE_NAME.test(name))
      throw new TypeError(`"${name}" is not a valid table name (lowercase, digits, _).`)
  if (!FIELD_NAME.test(spec.foreignKey))
    throw new TypeError(`"${spec.foreignKey}" is not a valid column name (lowercase, digits, _).`)
  const key = spec.keyKind === 'uuid' ? 'foreignUuid' : 'foreignId'
  const short = spec.sideTable.slice(0, 30)
  return `import { migration } from '@strutvane/framework/schema'

// Translations of ${spec.table} (@strutvane/translations), written by node strut translations:table ${spec.table}.
// One row per (record, locale, field); the ${spec.table} columns hold the source language. Deleting a
// record removes its translations. { internal: true }: no generated API; translations are
// validated and written only through @strutvane/translations, which checks update on the record.
export default migration({
  up(schema) {
    schema.create(
      '${spec.sideTable}',
      (t) => {
        t.id()
${tenantLine(spec.tenancy, spec.tenantColumn ?? 'tenant_id', '        ')}        t.${key}('${spec.foreignKey}').constrained('${spec.table}').cascadeOnDelete()
        t.string('locale', 35)
        t.string('field', 64)
        t.text('value')
        t.timestamps()
        t.unique(['${spec.foreignKey}', 'locale', 'field'], '${short}_record_locale_field_unique')
        t.index(['field', 'locale'], '${short}_field_locale_index')
      },
      { internal: true },
    )
  },
  down(schema) {
    schema.dropIfExists('${spec.sideTable}')
  },
})
`
}
