/**
 * Querying and sorting by translated values (RFC §5.3).
 *
 * - {@link whereTranslation} runs in the database: the ORM's `whereHas` on the app's own relation
 *   to the side table (default name `translations`), so the side table's tenant scope applies and
 *   every value is a bound parameter. The framework refuses `whereRaw` over tenant tables and
 *   can't add a relation to an app's class from outside, hence the one relation line in the model.
 * - {@link sortByTranslation} sorts an already loaded, bounded list with the locale's collation.
 *   The query builder can't order by a related row (RFC §11 gap 6), and an in-memory sort of a
 *   page would pretend to page, so it refuses more than {@link MAX_SORT} records.
 *
 * @module
 */
import { baseLanguage } from '@strutvane/framework/core'
import { invalid, issue } from './errors.ts'
import { FIELD_NAME } from './names.ts'
import { canonicalOrUndefined } from './validate.ts'

/** The most records {@link sortByTranslation} sorts. */
export const MAX_SORT = 1_000

/** The longest value or prefix {@link whereTranslation} matches. */
export const MAX_MATCH_LENGTH = 1_000

/** The side-table query members the constraint uses. */
export interface TranslationConstraint {
  where(column: string, value: unknown): TranslationConstraint
  whereIn(column: string, values: readonly unknown[]): TranslationConstraint
  whereStartsWith(column: string, prefix: string): TranslationConstraint
}

/**
 * A query over a translatable model that has the relation to its side table.
 *
 * @example
 * const query: TranslatableQuery<typeof builder> = Post.query()
 */
export interface TranslatableQuery<TSelf> {
  whereHas(relation: string, constrain: (query: TranslationConstraint) => void): TSelf
}

/** What to match: an exact value, or a prefix. */
export type TranslationMatch = string | { readonly startsWith: string }

/**
 * Keep records whose `field` is translated to `match` in `locale` or its base language.
 *
 * @throws TranslationsError `translations_validation_failed` for a bad field, locale or value
 * @example
 * whereTranslation(Post.query(), 'title', { startsWith: 'Bon' }, { locale: 'fr-CA' }).get()
 */
export function whereTranslation<TSelf>(
  query: TranslatableQuery<TSelf>,
  field: string,
  match: TranslationMatch,
  options: { readonly locale: string; readonly relation?: string },
): TSelf {
  const locale = canonicalOrUndefined(options.locale)
  const value = typeof match === 'string' ? match : match.startsWith
  if (!FIELD_NAME.test(field)) throw invalid([issue(['field'], 'unknown_field')])
  if (locale === undefined) throw invalid([issue(['locale'], 'invalid_locale', {}, 'locale')])
  if (typeof value !== 'string' || value.length > MAX_MATCH_LENGTH)
    throw invalid([issue(['value'], 'too_long', { max: MAX_MATCH_LENGTH })])
  const relation = options.relation ?? 'translations'
  if (!/^[a-z][A-Za-z0-9]{0,63}$/.test(relation))
    throw invalid([issue(['relation'], 'invalid_type', {}, 'relation')])
  const locales = [...new Set([locale, baseLanguage(locale)])]
  return query.whereHas(relation, (q) => {
    q.where('field', field).whereIn('locale', locales)
    if (typeof match === 'string') q.where('value', value)
    else q.whereStartsWith('value', value)
  })
}

/**
 * Sort loaded records by a (translated) field with the locale's collation, missing values last.
 * Pass records from `withTranslations` to sort by the translation.
 *
 * @experimental In-memory and bounded (≤ {@link MAX_SORT} records), because the framework's query
 * builder can't order by a related row yet (RFC §11 gap 6). It goes away, or becomes a database
 * order, once it can: don't build paging on it.
 * @throws TranslationsError `translations_validation_failed` for more than {@link MAX_SORT} records
 * @example
 * sortByTranslation(await translations().withTranslations(posts, { locale: 'fr' }), 'title', { locale: 'fr' })
 */
export function sortByTranslation<T extends Readonly<Record<string, unknown>>>(
  records: readonly T[],
  field: string,
  options: { readonly locale: string; readonly direction?: 'asc' | 'desc' },
): T[] {
  if (records.length > MAX_SORT) throw invalid([issue(['records'], 'too_many', { max: MAX_SORT })])
  const locale = canonicalOrUndefined(options.locale) ?? 'en'
  const collator = new Intl.Collator(locale, { sensitivity: 'base', numeric: true })
  const sign = options.direction === 'desc' ? -1 : 1
  return [...records].sort((a, b) => {
    const left = a[field]
    const right = b[field]
    if (typeof left !== 'string' && typeof right !== 'string') return 0
    if (typeof left !== 'string') return 1
    if (typeof right !== 'string') return -1
    return sign * collator.compare(left, right)
  })
}
