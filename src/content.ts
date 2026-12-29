/**
 * Translatable model content (RFC §3.2, §5.2): one side table per model (`post_translations`:
 * the record's key, `locale`, `field`, `value`), the record's own column holding the source text.
 *
 * - **Records are loaded in the caller's tenant first** through the app's own class (the
 *   instance's class; for a `{ table, id }` reference, the framework's model catalog on 0.6+, else
 *   the class registered on 0.5.8, else a plain class only with `plainRows`: `src/records.ts`), so
 *   its global scopes and connection apply, and a record that can't be loaded is
 *   `translations_not_found`. The side table is tenant-scoped in a tenancy app (ORM scope, RLS,
 *   composite foreign keys), so a translation can never be attached to another team's record.
 *   That holds for a global parent too (`countries`): each team translates shared rows for itself.
 *   A side table without a tenant column in a tenancy app is refused (`translations_invalid_config`)
 *   rather than used, because one team's write would change what every team reads (RFC §3.2).
 * - **Reads keep the caller's view:** `translate(post)` overlays the translated fields on
 *   `post.toJSON()`, so the class's `hidden` columns and the caller's `setVisible()` still apply.
 * - **Reads fall back** along `L` → `base(L)` → the column (the column is the fallback locale).
 * - **Writes are validated** (RFC §5.4: text rules, listed fields, enabled non-source locale) and
 *   run in one transaction; a unique violation from a racing writer re-reads the winner's row.
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'
import { baseLanguage } from '@strutvane/framework/core'
import { invalid, issue, isUniqueViolation, MAX_ISSUES, TranslationsError } from './errors.ts'
import { RECORD_KEY, TABLE_NAME } from './names.ts'
import {
  asRowModel,
  type ModelClassLike,
  type Row,
  type RowModel,
  rowModel,
  columnsOf as schemaColumnsOf,
} from './orm.ts'
import type { RecordSources } from './records.ts'
import { isPlainObject, type TranslatableSettings, type TranslationsSettings } from './settings.ts'
import { canonicalOrUndefined, checkLocale, checkText } from './validate.ts'

/** The most records {@link ContentTranslations.withTranslations} accepts in one call. */
export const MAX_BATCH = 500

/** The most side-table rows one read returns. */
const MAX_SIDE_ROWS = 10_000

/**
 * A record: a model instance of a configured table, or a `{ table, id }` reference.
 *
 * @example
 * const ref: RecordRef = { table: 'posts', id: 42 }
 */
export type RecordRef = object | { readonly table: string; readonly id: string | number }

/** A record's translations: locale → field → value. */
export type TranslationMap = Readonly<Record<string, Readonly<Record<string, string>>>>

/**
 * The content side of the service (see the module docs).
 *
 * @example
 * await content.setTranslations(post, 'fr', { title: 'Bonjour' })
 */
export class ContentTranslations {
  readonly #settings: TranslationsSettings
  /** Where `{ table, id }` references are loaded from (`src/records.ts`). */
  readonly sources: RecordSources
  readonly #tenancy: () => boolean

  /**
   * @param options.tenancy Whether the app uses tenancy, read like the runtime (default: off).
   */
  constructor(
    settings: TranslationsSettings,
    sources: RecordSources,
    options: { readonly tenancy?: () => boolean } = {},
  ) {
    this.#settings = settings
    this.sources = sources
    this.#tenancy = options.tenancy ?? (() => false)
  }

  /**
   * Load records of `model.table` through the app's own class (framework 0.5.8).
   *
   * @deprecated Framework 0.6's `ModelCatalogToken` replaces it (RFC-0029 §6.4).
   * @throws TranslationsError `translations_not_translatable`, `translations_invalid_config`
   * @example
   * content.register(Post)
   */
  register(model: ModelClassLike): void {
    this.sources.register(model)
  }

  /**
   * A translatable table's settings.
   *
   * @throws TranslationsError `translations_not_translatable`
   */
  config(table: string): TranslatableSettings {
    if (!TABLE_NAME.test(table) || !Object.hasOwn(this.#settings.models, table))
      throw new TranslationsError('translations_not_translatable')
    const found = this.#settings.models[table]
    if (found === undefined) throw new TranslationsError('translations_not_translatable')
    return found
  }

  /**
   * A record's translations, every locale.
   *
   * @example
   * await content.translationsOf(post) // { fr: { title: 'Bonjour' } }
   */
  async translationsOf(record: RecordRef): Promise<TranslationMap> {
    const { config, id } = await this.#load(record)
    const rows = await this.#side(config)
      .query()
      .where(config.foreignKey, id)
      .limit(MAX_SIDE_ROWS)
      .get()
    const out = Object.create(null) as Record<string, Record<string, string>>
    for (const row of rows) {
      const locale = String(row['locale'])
      const field = String(row['field'])
      if (!config.fields.includes(field)) continue
      const target = out[locale] ?? (Object.create(null) as Record<string, string>)
      target[field] = String(row['value'])
      out[locale] = target
    }
    return out
  }

  /**
   * The record's columns as a plain object, each translatable field resolved for `locale`.
   *
   * @example
   * await content.translate(post, { locale: 'fr-CA' }) // { id: 1, title: 'Bonjour', … }
   */
  async translate(
    record: RecordRef,
    options: { readonly locale?: string } = {},
  ): Promise<Record<string, unknown>> {
    const [first] = await this.withTranslations([record], options)
    if (first === undefined) throw new TranslationsError('translations_not_found')
    return first
  }

  /**
   * {@link translate} for a list, with one side-table query per table.
   *
   * @throws TranslationsError `translations_validation_failed` for more than {@link MAX_BATCH} records
   * @example
   * await content.withTranslations(posts, { locale: 'fr' })
   */
  async withTranslations(
    records: readonly RecordRef[],
    options: { readonly locale?: string } = {},
  ): Promise<Record<string, unknown>[]> {
    if (records.length > MAX_BATCH)
      throw invalid([issue(['records'], 'too_many', { max: MAX_BATCH })])
    const locale = this.#readLocale(options.locale)
    const chain = [...new Set([locale, baseLanguage(locale)])].filter(
      (l) => l !== this.#settings.fallbackLocale,
    )
    const loaded: Loaded[] = []
    // A few loads at a time: a 500-record batch must not take the whole connection pool.
    for (let start = 0; start < records.length; start += LOAD_CONCURRENCY)
      loaded.push(
        ...(await Promise.all(
          records.slice(start, start + LOAD_CONCURRENCY).map((record) => this.#load(record)),
        )),
      )
    const byTable = new Map<string, Map<string, Map<string, Map<string, string>>>>()
    for (const [table, items] of groupBy(loaded, (item) => item.config.table)) {
      const config = this.config(table)
      const values = new Map<string, Map<string, Map<string, string>>>()
      byTable.set(table, values)
      if (chain.length === 0) continue
      const rows = await this.#side(config)
        .query()
        .whereIn(config.foreignKey, [...new Set(items.map((item) => item.id))])
        .whereIn('locale', chain)
        .limit(MAX_SIDE_ROWS)
        .get()
      for (const row of rows) {
        const id = String(row[config.foreignKey])
        const perRecord = values.get(id) ?? new Map<string, Map<string, string>>()
        const perField = perRecord.get(String(row['field'])) ?? new Map<string, string>()
        perField.set(String(row['locale']), String(row['value']))
        perRecord.set(String(row['field']), perField)
        values.set(id, perRecord)
      }
    }
    return loaded.map(({ config, id, view }) => {
      const out = columnsOf(view)
      const perRecord = byTable.get(config.table)?.get(String(id))
      for (const field of config.fields) {
        const perField = perRecord?.get(field)
        const hit = chain.map((l) => perField?.get(l)).find((value) => value !== undefined)
        if (hit !== undefined) out[field] = hit
      }
      return out
    })
  }

  /**
   * Set translations of a record in one locale: a string per field, `null` removes it.
   *
   * @throws TranslationsError `translations_validation_failed`, `translations_not_found`
   * @example
   * await content.setTranslations(post, 'fr', { title: 'Bonjour', summary: null })
   */
  async setTranslations(
    record: RecordRef,
    locale: unknown,
    fields: unknown,
    options: { readonly only?: ReadonlySet<string> } = {},
  ): Promise<TranslationMap> {
    const { config, id } = await this.#load(record)
    const checked = this.checkFields(config, locale, fields, options.only)
    if ('issues' in checked) throw invalid(checked.issues)
    const side = this.#side(config)
    await side.transaction(async () => {
      for (const [field, value] of checked.changes) {
        const existing = await matchRow(side, config, id, checked.locale, field)
        if (value === null) {
          if (existing !== undefined) await existing.delete()
          continue
        }
        if (existing !== undefined) {
          Object.assign(existing, { value })
          await existing.save()
          continue
        }
        try {
          await side.transaction(() =>
            side.forceCreate({ [config.foreignKey]: id, locale: checked.locale, field, value }),
          )
        } catch (error) {
          if (!isUniqueViolation(error)) throw error
          const winner = await matchRow(side, config, id, checked.locale, field)
          if (winner === undefined) throw error
          Object.assign(winner, { value })
          await winner.save()
        }
      }
    })
    return this.translationsOf({ table: config.table, id })
  }

  /**
   * Remove a record's translations in one locale, or in every locale (`only`: of those fields
   * only). Returns how many rows went.
   *
   * @example
   * await content.forgetTranslations(post, 'fr')
   */
  async forgetTranslations(
    record: RecordRef,
    locale?: string,
    options: { readonly only?: ReadonlySet<string> } = {},
  ): Promise<number> {
    const { config, id } = await this.#load(record)
    let query = this.#side(config).query().where(config.foreignKey, id)
    if (locale !== undefined) {
      const checked = checkLocale(locale, ['locale'], { ...this.#settings, refuseSource: true })
      if ('issues' in checked) throw invalid(checked.issues)
      query = query.where('locale', checked.value)
    }
    // Only the fields the caller may read (the HTTP layer's field rules): never one it can't see.
    const { only } = options
    if (only !== undefined) {
      const allowed = config.fields.filter((field) => only.has(field))
      if (allowed.length === 0) return 0
      query = query.whereIn('field', allowed)
    }
    const rows = await query.limit(MAX_SIDE_ROWS).get()
    for (const row of rows) await row.delete()
    return rows.length
  }

  /**
   * Check a `{ field: value | null }` change for a table and locale without storing it. `only`
   * narrows the writable fields further (the HTTP layer passes the caller's readable fields,
   * `PermissionProvider.filterableFields`): any other field is `unknown_field`.
   *
   * @example
   * content.checkFields(config, 'fr', { title: 'Bonjour' })
   */
  checkFields(
    config: TranslatableSettings,
    locale: unknown,
    fields: unknown,
    only?: ReadonlySet<string>,
  ):
    | { readonly locale: string; readonly changes: ReadonlyMap<string, string | null> }
    | { readonly issues: readonly ValidationIssue[] } {
    const issues: ValidationIssue[] = []
    const checkedLocale = checkLocale(locale, ['locale'], { ...this.#settings, refuseSource: true })
    if ('issues' in checkedLocale) issues.push(...checkedLocale.issues)
    const changes = new Map<string, string | null>()
    if (!isPlainObject(fields)) issues.push(issue(['fields'], 'invalid_type', {}, 'fields'))
    else {
      const entries = Object.entries(fields)
      if (entries.length === 0) issues.push(issue(['fields'], 'nothing_to_change'))
      if (entries.length > config.fields.length)
        issues.push(issue(['fields'], 'too_many', { max: config.fields.length }))
      else
        for (const [index, [field, value]] of entries.entries()) {
          if (issues.length >= MAX_ISSUES) break
          if (!config.fields.includes(field) || (only !== undefined && !only.has(field))) {
            // Named by position: a request's own text never comes back in a problem.
            issues.push(issue(['fields', index], 'unknown_field'))
            continue
          }
          const path = ['fields', field]
          if (value === null) {
            changes.set(field, null)
            continue
          }
          const text = checkText(value, path, this.#settings.maxFieldLength, field)
          if ('issues' in text) issues.push(...text.issues)
          else changes.set(field, text.value)
        }
    }
    if (issues.length > 0 || 'issues' in checkedLocale) return { issues }
    return { locale: checkedLocale.value, changes }
  }

  /** Resolve a record reference to its row, table settings and key, in the current tenant. */
  async #load(record: RecordRef): Promise<Loaded> {
    const ref = refOf(record)
    const config = this.config(ref.table)
    const { id } = ref
    if (typeof id !== 'number' && typeof id !== 'string')
      throw new TranslationsError('translations_not_found')
    if (!RECORD_KEY.test(String(id))) throw new TranslationsError('translations_not_found')
    const { model, plain } = await this.#modelFor(ref.table, ref.model, config)
    const row = await model.query().find(id)
    if (row === undefined) throw new TranslationsError('translations_not_found')
    const view = ref.model !== undefined ? record : plain ? plainView(row, config) : row
    return { config, id, row, view }
  }

  /**
   * The class a record is loaded with: the instance's own, else the table's source. `plain`: the
   * generic class of `plainRows`, which knows nothing of the app class's `hidden` columns.
   */
  async #modelFor(
    table: string,
    own: ModelClassLike | undefined,
    config: TranslatableSettings,
  ): Promise<{ readonly model: RowModel; readonly plain: boolean }> {
    if (own !== undefined) {
      this.sources.check(table, config.fields, own)
      return { model: asRowModel(own), plain: false }
    }
    const source = await this.sources.source(table)
    if (source === undefined) throw new TranslationsError('translations_not_translatable')
    return { model: source.model, plain: source.kind === 'plain' }
  }

  #side(config: TranslatableSettings): RowModel {
    if (this.#tenancy()) {
      const columns = schemaColumnsOf(config.sideTable)
      if (columns !== undefined && ![...columns.values()].some((column) => column.tenant === true))
        throw new TranslationsError('translations_invalid_config', {
          message: `${config.sideTable} has no tenant column, but the app uses tenancy: one team's translations would reach every team.`,
          hint: `Drop ${config.sideTable} in a migration and run node strut translations:table ${config.table} again (it writes a per-tenant side table), then node strut migrate.`,
        })
    }
    return rowModel(config.sideTable)
  }

  #readLocale(locale: string | undefined): string {
    const canonical = locale === undefined ? undefined : canonicalOrUndefined(locale)
    return canonical ?? this.#settings.fallbackLocale
  }
}

/** How many records {@link ContentTranslations.withTranslations} loads at once. */
const LOAD_CONCURRENCY = 10

interface Loaded {
  readonly config: TranslatableSettings
  readonly id: string | number
  readonly row: Row
  /** What the caller sees: their own instance, or the reloaded row for a `{ table, id }`. */
  readonly view: object
}

/**
 * A record reference: a plain `{ table, id }` object, or a model instance (its class's `table`).
 * Only a plain object is read as a reference, so a row with a column named `table` can never
 * point the call at another model.
 */
function refOf(record: RecordRef): {
  readonly table: string
  readonly id: unknown
  readonly model?: ModelClassLike
} {
  const own = record as { readonly table?: unknown; readonly id?: unknown }
  if (isPlainObject(record)) {
    if (typeof own.table !== 'string') throw new TranslationsError('translations_not_translatable')
    return { table: own.table, id: own.id }
  }
  const model = record.constructor as Partial<ModelClassLike> & { readonly query?: unknown }
  if (typeof model.table !== 'string' || typeof model.query !== 'function')
    throw new TranslationsError('translations_not_translatable')
  return { table: model.table, id: own.id, model: model as ModelClassLike }
}

function matchRow(
  side: RowModel,
  config: TranslatableSettings,
  id: string | number,
  locale: string,
  field: string,
): Promise<Row | undefined> {
  return side
    .query()
    .where(config.foreignKey, id)
    .where('locale', locale)
    .where('field', field)
    .first()
}

/** A record's columns as a fresh plain object (`toJSON()` when the model has one). */
/**
 * What a `plainRows` record shows: its key and the translatable fields only. The generic class
 * can't apply the app class's `hidden` columns or accessors, so every other column is left out
 * rather than exposed (an app that sends the view in a response would leak, for example,
 * `internal_notes`). Apps that need the whole record pass their own instance instead.
 */
function plainView(row: object, config: TranslatableSettings): Record<string, unknown> {
  const all = columnsOf(row)
  const out: Record<string, unknown> = {}
  for (const name of ['id', ...config.fields]) if (Object.hasOwn(all, name)) out[name] = all[name]
  return out
}

function columnsOf(row: object): Record<string, unknown> {
  const json = (row as { readonly toJSON?: unknown }).toJSON
  const source: unknown = typeof json === 'function' ? json.call(row) : row
  const out: Record<string, unknown> = {}
  if (typeof source === 'object' && source !== null)
    for (const [key, value] of Object.entries(source)) if (key !== '__proto__') out[key] = value
  return out
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const item of items) {
    const name = key(item)
    const list = out.get(name) ?? []
    list.push(item)
    out.set(name, list)
  }
  return out
}
