/**
 * Names and patterns: the package's tables, catalog keys, locales, string refs, translatable
 * tables, fields and record keys. Every value from a URL, a body or the config passes one of these
 * patterns before it is used anywhere, and every pattern is anchored and length-capped.
 *
 * @module
 */

/** App-wide string overrides (global in tenancy apps). */
export const OVERRIDES_TABLE = 'translation_overrides'

/** Per-tenant string overrides (only in tenancy apps). */
export const TENANT_OVERRIDES_TABLE = 'tenant_translation_overrides'

/**
 * A catalog key: the framework's rule for message keys (`ScreenText.key`).
 *
 * @example
 * CATALOG_KEY.test('invoices.created') // true
 */
export const CATALOG_KEY: RegExp = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/

/**
 * The shape of a BCP 47 tag before canonicalisation (letters, digits and hyphens, at most 35).
 * `canonicalLocale` from the framework decides whether it is a real tag.
 *
 * @example
 * LOCALE_SHAPE.test('pt-BR') // true
 */
export const LOCALE_SHAPE: RegExp = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,4}$/

/** A table or column name (lowercase, digits, `_`). */
export const TABLE_NAME: RegExp = /^[a-z][a-z0-9_]{0,62}$/

/** A translatable field: a column name, at most 64 characters (the side table's `field`). */
export const FIELD_NAME: RegExp = /^[a-z][a-z0-9_]{0,63}$/

/** A model (policy target) name: `Post`, `InvoiceLine`. */
export const MODEL_NAME: RegExp = /^[A-Z][A-Za-z0-9]{0,99}$/

/** A record key in a URL: a positive integer or a UUID. */
export const RECORD_KEY: RegExp =
  /^(?:[1-9][0-9]{0,14}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/**
 * A string ref, `<locale>~<key>`: one URL-safe id per (locale, key), so a screen row has one id.
 *
 * @example
 * parseRef('fr~invoices.created') // { locale: 'fr', key: 'invoices.created' }
 */
export function parseRef(
  ref: string,
): { readonly locale: string; readonly key: string } | undefined {
  const at = ref.indexOf('~')
  if (at <= 0 || ref.length > 170) return undefined
  const locale = ref.slice(0, at)
  const key = ref.slice(at + 1)
  return LOCALE_SHAPE.test(locale) && CATALOG_KEY.test(key) ? { locale, key } : undefined
}

/**
 * The ref of a (locale, key).
 *
 * @example
 * refOf('fr', 'nav.home') // 'fr~nav.home'
 */
export function refOf(locale: string, key: string): string {
  return `${locale}~${key}`
}

/**
 * Tables owned by the framework or the identity packages: never translatable here. A copy of the
 * framework's internal list (RFC §11 gap 9: `isInternalTable` is not exported).
 */
export const INTERNAL_TABLES: ReadonlySet<string> = new Set([
  'migrations',
  'seeders',
  'users',
  'sessions',
  'cache',
  'cache_locks',
  'jobs',
  'job_batches',
  'job_batch_jobs',
  'failed_jobs',
  'queue_locks',
  'queue_outbox',
  'queue_completed',
  'notifications',
  'schedule_locks',
  'password_reset_tokens',
  'personal_access_tokens',
  'passkeys',
  'roles',
  'permissions',
  'user_roles',
  'role_permissions',
  'team_members',
  'team_invitations',
  'teams',
  'audit_events',
  'strutvane_migrations',
  OVERRIDES_TABLE,
  TENANT_OVERRIDES_TABLE,
])

/**
 * Is `table` a framework, identity or package table?
 *
 * @example
 * isInternalTable('team_members') // true
 */
export function isInternalTable(table: string): boolean {
  return INTERNAL_TABLES.has(table) || table.startsWith('team_')
}

/**
 * The singular of a table name, the framework's naming rule (RFC §11 gap 9).
 *
 * @example
 * tableSingular('categories') // 'category'
 */
export function tableSingular(table: string): string {
  if (table.endsWith('ies')) return `${table.slice(0, -3)}y`
  if (table.endsWith('ses')) return table.slice(0, -2)
  return table.endsWith('s') ? table.slice(0, -1) : table
}

const IRREGULAR_SINGULARS: ReadonlyMap<string, string> = new Map([
  ['people', 'person'],
  ['children', 'child'],
  ['men', 'man'],
  ['women', 'woman'],
  ['mice', 'mouse'],
  ['data', 'datum'],
])
const UNCOUNTABLE: ReadonlySet<string> = new Set([
  'equipment',
  'information',
  'media',
  'news',
  'series',
  'species',
])

function singularWord(word: string): string {
  if (UNCOUNTABLE.has(word)) return word
  const irregular = IRREGULAR_SINGULARS.get(word)
  if (irregular !== undefined) return irregular
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (/(x|z|ch|sh|ss|[^aeiou]us)es$/.test(word)) return word.slice(0, -2)
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) return word.slice(0, -1)
  return word
}

/**
 * The resource name the framework's permissions use for a table: `post` in `post.update`, the
 * camelCase singular (`blog_posts` → `blogPost`, `people` → `person`). It is what the framework's
 * CRUD API passes to `PermissionProvider.filterableFields`, so field rules written for a resource
 * apply to its translations too. A copy of the framework's internal inflector (RFC §11 gap 9);
 * the access check confirms it against the framework's `ResourceCatalog` and serves no field when
 * the two disagree, so a drift in this copy fails closed.
 *
 * @example
 * resourceTypeOf('invoice_lines') // 'invoiceLine'
 */
export function resourceTypeOf(table: string): string {
  const words = table.split('_')
  const last = words.pop() ?? ''
  return [...words, singularWord(last)]
    .filter((word) => word !== '')
    .map((word, index) =>
      index === 0
        ? `${word.charAt(0).toLowerCase()}${word.slice(1)}`
        : `${word.charAt(0).toUpperCase()}${word.slice(1)}`,
    )
    .join('')
}

/**
 * The default side table and its key for a translatable table.
 *
 * @example
 * sideTableFor('posts') // { table: 'post_translations', foreignKey: 'post_id' }
 */
export function sideTableFor(table: string): {
  readonly table: string
  readonly foreignKey: string
} {
  const own = tableSingular(table)
  return { table: `${own}_translations`, foreignKey: `${own}_id` }
}

/**
 * The default model (policy target) name for a table: the singular in PascalCase.
 *
 * @example
 * modelNameFor('invoice_lines') // 'InvoiceLine'
 */
export function modelNameFor(table: string): string {
  const words = table.split('_').filter((word) => word !== '')
  const last = words.pop() ?? table
  return [...words, tableSingular(last)]
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join('')
}
