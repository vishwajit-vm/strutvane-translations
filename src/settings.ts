/**
 * `config/translations.ts`, validated once at boot (RFC §9).
 *
 * Unknown keys are refused (a typo such as `model` for `models` must not silently translate
 * nothing), and so is every value outside its documented shape: a wrong setup is a boot error that
 * names the setting, never a quiet hole.
 *
 * @module
 */
import type { Permission } from '@strutvane/framework/contracts'
import { canonicalLocale } from '@strutvane/framework/core'
import { TranslationsError } from './errors.ts'
import {
  CATALOG_KEY,
  FIELD_NAME,
  isInternalTable,
  LOCALE_SHAPE,
  MODEL_NAME,
  modelNameFor,
  sideTableFor,
  TABLE_NAME,
} from './names.ts'

/** The config key (`config/translations.ts`). */
export const CONFIG_KEY = 'translations'

/** The default API path. Its last segment starts with `_` so it never meets a resource route. */
export const DEFAULT_PATH = '/api/_translations'

/** A size limit: its default and the most it may be set to. */
export interface Limit {
  readonly default: number
  readonly cap: number
}

/** Defaults and hard caps of the size limits (RFC §9). */
export const LIMITS: Readonly<
  Record<'maxValueLength' | 'maxFieldLength' | 'maxImportKeys', Limit>
> = Object.freeze({
  maxValueLength: { default: 2_000, cap: 10_000 },
  maxFieldLength: { default: 10_000, cap: 100_000 },
  maxImportKeys: { default: 5_000, cap: 20_000 },
})

/** The default cache lifetime in seconds. */
export const DEFAULT_CACHE_TTL = 300

/** The most locales and fields one config may list. */
export const MAX_LOCALES = 100
export const MAX_FIELDS = 50

/**
 * One translatable table, resolved.
 *
 * @example
 * const posts: TranslatableSettings = { table: 'posts', model: 'Post', modelConfigured: false, fields: ['title'], sideTable: 'post_translations', foreignKey: 'post_id', plainRows: false }
 */
export interface TranslatableSettings {
  readonly table: string
  /**
   * The app's model class name for the table (`models.<table>.model`, else the table's singular
   * in PascalCase). Only checked against the framework's model catalog: a configured name the
   * catalog disagrees with stops the table (RFC §5.2). Never used to find a policy.
   */
  readonly model: string
  /** Was {@link model} written in the config (so a disagreeing catalog is an error)? */
  readonly modelConfigured: boolean
  readonly fields: readonly string[]
  readonly sideTable: string
  /** The side table's key to the record. */
  readonly foreignKey: string
  /**
   * Framework 0.5.8 only: load `{ table, id }` references with a plain class over the table when
   * the app registered none (its global scopes and accessors don't apply). Off by default.
   */
  readonly plainRows: boolean
}

/**
 * The resolved settings.
 *
 * @example
 * resolveSettings({ locales: ['en', 'fr'] }).fallbackLocale // 'en'
 */
export interface TranslationsSettings {
  /** Canonical locales that may be translated; always includes {@link fallbackLocale}. */
  readonly locales: readonly string[]
  /**
   * The source language. Must equal the framework's message fallback locale (the provider checks
   * it at boot): the key list and every source string come from that locale's catalogs.
   */
  readonly fallbackLocale: string
  readonly models: Readonly<Record<string, TranslatableSettings>>
  readonly path: string
  readonly bundle: { readonly public: boolean; readonly include: readonly string[] }
  /** Key prefixes whose values may use the small inline tag set. */
  readonly html: readonly string[]
  readonly maxValueLength: number
  readonly maxFieldLength: number
  readonly maxImportKeys: number
  /** Seconds; 0 turns the cache off. */
  readonly cacheTtl: number
  /** A store of `config/cache.ts`, or `null` for the default store. */
  readonly cacheStore: string | null
  readonly permissions: { readonly view: Permission; readonly update: Permission }
  readonly routes: boolean
  readonly screens: boolean
}

const KNOWN_KEYS = [
  'locales',
  'fallbackLocale',
  'models',
  'path',
  'bundle',
  'html',
  'maxValueLength',
  'maxFieldLength',
  'maxImportKeys',
  'cacheTtl',
  'cacheStore',
  'permissions',
  'routes',
  'screens',
] as const
const MODEL_KEYS = ['fields', 'model', 'table', 'foreignKey', 'plainRows'] as const
const PERMISSION = /^[a-z][a-z0-9_-]{0,63}\.[a-z][a-z0-9_-]{0,63}$/
const PREFIX = /^(?:\*|[A-Za-z][A-Za-z0-9_.-]{0,127})$/

/**
 * Validate `config/translations.ts` (or nothing: every value has a default).
 *
 * @throws TranslationsError `translations_invalid_config`, naming the setting
 * @example
 * resolveSettings({ locales: ['en', 'fr'], models: { posts: { fields: ['title'] } } })
 */
export function resolveSettings(input: unknown): TranslationsSettings {
  const raw = input ?? {}
  if (!isPlainObject(raw)) throw setting('(root)', 'an object')
  for (const key of Object.keys(raw))
    if (!(KNOWN_KEYS as readonly string[]).includes(key))
      throw setting(key.slice(0, 64), `one of the known settings (${KNOWN_KEYS.join(', ')})`)
  const fallbackLocale = locale(raw['fallbackLocale'] ?? 'en', 'fallbackLocale')
  const locales = localeList(raw['locales'], fallbackLocale)
  return {
    locales,
    fallbackLocale,
    models: models(raw['models']),
    path: path(raw['path']),
    bundle: bundle(raw['bundle']),
    html: prefixes(raw['html'], 'html', []),
    maxValueLength: whole(raw['maxValueLength'], 'maxValueLength', 1, LIMITS.maxValueLength),
    maxFieldLength: whole(raw['maxFieldLength'], 'maxFieldLength', 1, LIMITS.maxFieldLength),
    maxImportKeys: whole(raw['maxImportKeys'], 'maxImportKeys', 1, LIMITS.maxImportKeys),
    cacheTtl: whole(raw['cacheTtl'], 'cacheTtl', 0, { default: DEFAULT_CACHE_TTL, cap: 86_400 }),
    cacheStore: cacheStore(raw['cacheStore']),
    permissions: permissions(raw['permissions']),
    routes: bool(raw['routes'], 'routes', true),
    screens: bool(raw['screens'], 'screens', true),
  }
}

function locale(raw: unknown, name: string): string {
  const canonical =
    typeof raw === 'string' && LOCALE_SHAPE.test(raw) ? canonicalLocale(raw) : undefined
  if (canonical === undefined) throw setting(name, "a language tag such as 'en' or 'pt-BR'")
  return canonical
}

function localeList(raw: unknown, fallback: string): readonly string[] {
  if (raw === undefined) return Object.freeze([fallback])
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_LOCALES)
    throw setting('locales', `a non-empty list of at most ${MAX_LOCALES} language tags`)
  const out = [...new Set(raw.map((item: unknown, index) => locale(item, `locales.${index}`)))]
  if (!out.includes(fallback))
    throw setting('locales', `a list that includes the fallbackLocale (${fallback})`)
  return Object.freeze(out)
}

function models(raw: unknown): Readonly<Record<string, TranslatableSettings>> {
  if (raw === undefined) return Object.freeze({})
  if (!isPlainObject(raw))
    throw setting('models', "an object of tables, such as { posts: { fields: ['title'] } }")
  const out = Object.create(null) as Record<string, TranslatableSettings>
  const sides = new Set<string>()
  for (const [table, value] of Object.entries(raw)) {
    const where = `models.${table.slice(0, 64)}`
    if (!TABLE_NAME.test(table)) throw setting(where, 'a table name (lowercase, digits, _)')
    if (isInternalTable(table))
      throw setting(
        where,
        'an app table (framework, identity and package tables can not be listed)',
      )
    if (!isPlainObject(value)) throw setting(where, "an object, such as { fields: ['title'] }")
    for (const key of Object.keys(value))
      if (!(MODEL_KEYS as readonly string[]).includes(key))
        throw setting(`${where}.${key.slice(0, 64)}`, `one of ${MODEL_KEYS.join(', ')}`)
    const fields = value['fields']
    if (
      !Array.isArray(fields) ||
      fields.length === 0 ||
      fields.length > MAX_FIELDS ||
      !fields.every((field) => typeof field === 'string' && FIELD_NAME.test(field))
    )
      throw setting(`${where}.fields`, `a non-empty list of at most ${MAX_FIELDS} column names`)
    if (fields.includes('id')) throw setting(`${where}.fields`, 'columns other than id')
    const defaults = sideTableFor(table)
    const configuredModel = optional(
      value['model'],
      `${where}.model`,
      MODEL_NAME,
      'a PascalCase name',
    )
    const resolved: TranslatableSettings = Object.freeze({
      table,
      model: configuredModel ?? modelNameFor(table),
      modelConfigured: configuredModel !== undefined,
      fields: Object.freeze([...new Set(fields as string[])]),
      sideTable:
        optional(value['table'], `${where}.table`, TABLE_NAME, 'a table name') ?? defaults.table,
      foreignKey:
        optional(value['foreignKey'], `${where}.foreignKey`, TABLE_NAME, 'a column name') ??
        defaults.foreignKey,
      plainRows: bool(value['plainRows'], `${where}.plainRows`, false),
    })
    if (['id', 'locale', 'field', 'value'].includes(resolved.foreignKey))
      throw setting(`${where}.foreignKey`, 'a column other than id, locale, field and value')
    if (Object.hasOwn(raw, resolved.sideTable) || isInternalTable(resolved.sideTable))
      throw setting(`${where}.table`, 'a table of its own (not a listed or framework table)')
    if (sides.has(resolved.sideTable))
      throw setting(`${where}.table`, 'a table no other model uses')
    sides.add(resolved.sideTable)
    out[table] = resolved
  }
  return Object.freeze(out)
}

function path(raw: unknown): string {
  if (raw === undefined) return DEFAULT_PATH
  if (typeof raw !== 'string' || !/^(?:\/[A-Za-z0-9_-]{1,50}){1,5}$/.test(raw))
    throw setting('path', `a path such as ${DEFAULT_PATH} (segments of letters, digits, _ and -)`)
  if (!(raw.split('/').at(-1) ?? '').startsWith('_'))
    throw setting('path', `a path whose last segment starts with _ (such as ${DEFAULT_PATH})`)
  return raw
}

function bundle(raw: unknown): TranslationsSettings['bundle'] {
  if (raw === undefined) return Object.freeze({ public: true, include: Object.freeze(['*']) })
  if (!isPlainObject(raw))
    throw setting('bundle', "an object such as { public: true, include: ['*'] }")
  for (const key of Object.keys(raw))
    if (key !== 'public' && key !== 'include')
      throw setting(`bundle.${key.slice(0, 64)}`, 'one of public, include')
  return Object.freeze({
    public: bool(raw['public'], 'bundle.public', true),
    include: prefixes(raw['include'], 'bundle.include', ['*']),
  })
}

function prefixes(raw: unknown, name: string, fallback: readonly string[]): readonly string[] {
  if (raw === undefined) return Object.freeze([...fallback])
  if (
    !Array.isArray(raw) ||
    raw.length > 200 ||
    !raw.every((item) => typeof item === 'string' && PREFIX.test(item))
  )
    throw setting(
      name,
      "a list of at most 200 key prefixes (such as 'ui.' or 'invoices'), or ['*']",
    )
  return Object.freeze([...new Set(raw as string[])])
}

function whole(
  raw: unknown,
  name: string,
  min: number,
  limit: { readonly default: number; readonly cap: number },
): number {
  if (raw === undefined) return limit.default
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > limit.cap)
    throw setting(name, `a whole number from ${min} to ${limit.cap}`)
  return raw
}

function cacheStore(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(raw))
    throw setting('cacheStore', 'null, or the name of a store in config/cache.ts')
  return raw
}

function permissions(raw: unknown): TranslationsSettings['permissions'] {
  const fallback: { view: Permission; update: Permission } = {
    view: 'translations.view',
    update: 'translations.update',
  }
  if (raw === undefined) return Object.freeze(fallback)
  if (!isPlainObject(raw)) throw setting('permissions', '{ view, update }')
  for (const key of Object.keys(raw))
    if (key !== 'view' && key !== 'update')
      throw setting(`permissions.${key.slice(0, 64)}`, 'one of view, update')
  const pick = (key: 'view' | 'update'): Permission => {
    const value = raw[key]
    if (value === undefined) return fallback[key]
    if (typeof value !== 'string' || !PERMISSION.test(value))
      throw setting(`permissions.${key}`, "a permission such as 'translations.update'")
    return value as Permission
  }
  return Object.freeze({ view: pick('view'), update: pick('update') })
}

function bool(raw: unknown, name: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback
  if (typeof raw !== 'boolean') throw setting(name, 'true or false')
  return raw
}

function optional(raw: unknown, name: string, pattern: RegExp, what: string): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !pattern.test(raw)) throw setting(name, what)
  return raw
}

function setting(name: string, expected: string): TranslationsError {
  return new TranslationsError('translations_invalid_config', {
    message: `config/translations.ts: ${name} must be ${expected}.`,
  })
}

/**
 * Is `key` matched by one of the prefixes (`*` matches every key)?
 *
 * @example
 * matchesPrefix('ui.list.empty', ['ui.']) // true
 */
export function matchesPrefix(key: string, list: readonly string[]): boolean {
  return CATALOG_KEY.test(key) && list.some((prefix) => prefix === '*' || key.startsWith(prefix))
}

/**
 * A plain object (no class instance, no array).
 *
 * @example
 * isPlainObject({}) // true
 */
export function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
