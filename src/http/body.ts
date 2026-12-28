/**
 * Request bodies, checked for shape only; the values are checked by the service (RFC §5.4).
 * Unknown keys are one issue at the body itself (their names are input and never echoed), and
 * objects are read with `Object.hasOwn` only, so a prototype key is never a field.
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'
import { invalid, issue } from '../errors.ts'
import { isPlainObject } from '../settings.ts'

/**
 * Check `{ value }` (PUT `/strings/{ref}`).
 *
 * @throws TranslationsError `translations_validation_failed`
 * @example
 * parseValueBody({ value: 'Accueil' }) // 'Accueil'
 */
export function parseValueBody(raw: unknown): unknown {
  const body = object(raw)
  const issues = unknownKeys(body, ['value'])
  if (!Object.hasOwn(body, 'value')) issues.push(issue(['value'], 'required'))
  if (issues.length > 0) throw invalid(issues)
  return body['value']
}

/**
 * A checked import body.
 *
 * @example
 * const body: ImportBody = { locale: 'fr', messages: {}, mode: 'merge', dryRun: false }
 */
export interface ImportBody {
  readonly locale: unknown
  readonly messages: unknown
  readonly mode: 'merge' | 'replace'
  readonly dryRun: boolean
}

/**
 * Check `{ locale, messages, mode?, dryRun? }` (POST `/import`).
 *
 * @throws TranslationsError `translations_validation_failed`
 * @example
 * parseImportBody({ locale: 'fr', messages: { 'nav.home': 'Accueil' } })
 */
export function parseImportBody(raw: unknown): ImportBody {
  const body = object(raw)
  const issues = unknownKeys(body, ['locale', 'messages', 'mode', 'dryRun'])
  if (!Object.hasOwn(body, 'locale')) issues.push(issue(['locale'], 'required', {}, 'locale'))
  if (!Object.hasOwn(body, 'messages')) issues.push(issue(['messages'], 'required', {}, 'messages'))
  const mode = body['mode']
  if (mode !== undefined && mode !== 'merge' && mode !== 'replace')
    issues.push(issue(['mode'], 'invalid_mode', {}, 'mode'))
  const dryRun = body['dryRun']
  if (dryRun !== undefined && typeof dryRun !== 'boolean')
    issues.push(issue(['dryRun'], 'invalid_type', {}, 'dryRun'))
  if (issues.length > 0) throw invalid(issues)
  return {
    locale: body['locale'],
    messages: body['messages'],
    mode: mode === 'replace' ? 'replace' : 'merge',
    dryRun: dryRun === true,
  }
}

/**
 * Check `{ fields }` (PUT `/models/{table}/{id}/{locale}`).
 *
 * @throws TranslationsError `translations_validation_failed`
 * @example
 * parseFieldsBody({ fields: { title: 'Bonjour' } })
 */
export function parseFieldsBody(raw: unknown): unknown {
  const body = object(raw)
  const issues = unknownKeys(body, ['fields'])
  if (!Object.hasOwn(body, 'fields')) issues.push(issue(['fields'], 'required', {}, 'fields'))
  if (issues.length > 0) throw invalid(issues)
  return body['fields']
}

function object(raw: unknown): Readonly<Record<string, unknown>> {
  if (!isPlainObject(raw)) throw invalid([issue([], 'invalid_type', {}, 'body')])
  return raw
}

function unknownKeys(
  body: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
): ValidationIssue[] {
  return Object.keys(body).some((key) => !allowed.includes(key)) ? [issue([], 'unknown_key')] : []
}
