/**
 * The strict query-string parsers. Every parameter has one documented shape, and anything else is
 * a `400 translations_invalid_query`: an unknown parameter, the same parameter twice, a limit out
 * of range, a malformed cursor, locale or prefix. A typo must never silently widen a query.
 * Messages name the parameter, never echo its value.
 *
 * @module
 */
import { TranslationsError } from '../errors.ts'
import { CATALOG_KEY } from '../names.ts'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../strings.ts'

/** The longest `q` (a key prefix). */
export const MAX_PREFIX = 128

/**
 * A parsed strings-list query.
 *
 * @example
 * const query: StringsQuery = { locale: 'fr', q: 'nav.', overridden: undefined, cursor: undefined, limit: 50 }
 */
export interface StringsQuery {
  /** The raw locale (checked against `locales` by the service), or `undefined`. */
  readonly locale: string | undefined
  readonly q: string | undefined
  readonly overridden: boolean | undefined
  readonly cursor: string | undefined
  readonly limit: number
}

/**
 * Parse `GET /strings?locale=&q=&overridden=&cursor=&limit=`.
 *
 * @throws TranslationsError `translations_invalid_query`
 * @example
 * parseStringsQuery(new URLSearchParams('locale=fr&q=nav.'))
 */
export function parseStringsQuery(params: URLSearchParams): StringsQuery {
  const values = single(params, ['locale', 'q', 'overridden', 'cursor', 'limit'])
  return {
    locale: localeParam(values.get('locale')),
    q: prefixParam(values.get('q')),
    overridden: boolParam(values.get('overridden'), 'overridden'),
    cursor: cursorParam(values.get('cursor')),
    limit: whole(values.get('limit'), 'limit', 1, MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE),
  }
}

/**
 * Parse `GET /missing?locale=&cursor=&limit=`.
 *
 * @throws TranslationsError `translations_invalid_query`
 * @example
 * parseMissingQuery(new URLSearchParams('locale=pt-BR'))
 */
export function parseMissingQuery(params: URLSearchParams): {
  readonly locale: string | undefined
  readonly cursor: string | undefined
  readonly limit: number
} {
  const values = single(params, ['locale', 'cursor', 'limit'])
  return {
    locale: localeParam(values.get('locale')),
    cursor: cursorParam(values.get('cursor')),
    limit: whole(values.get('limit'), 'limit', 1, MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE),
  }
}

/**
 * Parse `GET /bundle?locale=` (no locale: negotiated from `Accept-Language`).
 *
 * @throws TranslationsError `translations_invalid_query`
 * @example
 * parseBundleQuery(new URLSearchParams('locale=fr')) // 'fr'
 */
export function parseBundleQuery(params: URLSearchParams): string | undefined {
  return localeParam(single(params, ['locale']).get('locale'))
}

/**
 * Parse `GET /export?locale=&effective=` (locale required).
 *
 * @throws TranslationsError `translations_invalid_query`
 * @example
 * parseExportQuery(new URLSearchParams('locale=fr&effective=true'))
 */
export function parseExportQuery(params: URLSearchParams): {
  readonly locale: string
  readonly effective: boolean
} {
  const values = single(params, ['locale', 'effective'])
  const locale = localeParam(values.get('locale'))
  if (locale === undefined) bad('locale is required')
  return { locale, effective: boolParam(values.get('effective'), 'effective') ?? false }
}

/**
 * Refuse any query string (routes that take none).
 *
 * @throws TranslationsError `translations_invalid_query`
 * @example
 * parseNoQuery(new URLSearchParams(''))
 */
export function parseNoQuery(params: URLSearchParams): void {
  single(params, [])
}

function localeParam(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,4}$/.test(value))
    bad("locale must be a language tag such as 'fr' or 'pt-BR'")
  return value
}

function prefixParam(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined
  if (value.length > MAX_PREFIX || !/^[A-Za-z0-9_.-]+$/.test(value))
    bad(`q must be the start of a key (letters, digits, _ . -; at most ${MAX_PREFIX} characters)`)
  return value
}

function cursorParam(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  if (!CATALOG_KEY.test(value)) bad('cursor must be the next_cursor of a previous page')
  return value
}

function boolParam(value: string | undefined, name: string): boolean | undefined {
  if (value === undefined) return undefined
  if (value === 'true' || value === '1') return true
  if (value === 'false' || value === '0') return false
  bad(`${name} must be true or false`)
}

function single(params: URLSearchParams, allowed: readonly string[]): Map<string, string> {
  const values = new Map<string, string>()
  for (const [name, value] of params) {
    if (!allowed.includes(name))
      bad(
        allowed.length === 0
          ? 'this route takes no query parameters'
          : `unknown parameter (allowed: ${allowed.join(', ')})`,
      )
    if (values.has(name)) bad('a parameter may be given once')
    values.set(name, value)
  }
  return values
}

function whole(
  value: string | undefined,
  name: string,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === undefined) return fallback
  if (!/^[0-9]{1,7}$/.test(value)) bad(`${name} must be a whole number from ${min} to ${max}`)
  const n = Number(value)
  if (n < min || n > max) bad(`${name} must be a whole number from ${min} to ${max}`)
  return n
}

function bad(message: string): never {
  throw new TranslationsError('translations_invalid_query', { message })
}
