/**
 * Validation of every value before it is stored (RFC §5.4). One module, so the HTTP API, the
 * service, imports and the CLI all apply exactly the same rules.
 *
 * - **Text:** a string, NFC-normalised, length in code points, and no control, format (bidi
 *   controls, zero-width characters other than ZWJ/ZWNJ), private-use, unassigned, surrogate or
 *   line/paragraph-separator code points (Trojan Source: these reorder or hide what a reader sees).
 *   `\n` and `\t` are allowed.
 * - **Messages** (catalog strings) also: ICU syntax that the framework's own formatter parses,
 *   placeholders equal to the source string's, and no HTML unless the key is allow-listed (then
 *   six attribute-free inline tags only).
 *
 * Nothing here renders or evaluates a value. Escaping happens where a value is rendered.
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'
import { canonicalLocale, formatMessage } from '@strutvane/framework/core'
import { issue } from './errors.ts'
import { LOCALE_SHAPE } from './names.ts'
import { matchesPrefix } from './settings.ts'

/** The code points refused in any stored text (see the module docs). */
const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Zl}\p{Zp}]/u
/** The code points of {@link FORBIDDEN} that text needs: tab, newline, ZWNJ, ZWJ. */
const ALLOWED_INVISIBLE = /[\t\n\u200C\u200D]/g
/** The start of an HTML tag, comment, doctype or processing instruction. */
const HTML_START = /<[A-Za-z/!?]/
/** The inline tags an allow-listed key may use: no attributes, nothing else. */
const SAFE_TAGS = /<\/?(?:b|strong|i|em|code)>|<br\s?\/?>/gi
const IDENT = /^[A-Za-z_][\w.-]*$/
const MAX_DEPTH = 8

/**
 * Check one piece of text. Returns the NFC form, or the issues.
 *
 * @example
 * checkText('Bonjour\u202E', ['value'], 2000) // { issues: [{ code: 'invalid_characters', … }] }
 */
export function checkText(
  value: unknown,
  path: readonly (string | number)[],
  max: number,
  attribute = 'value',
): { readonly value: string } | { readonly issues: readonly ValidationIssue[] } {
  if (typeof value !== 'string') return { issues: [issue(path, 'invalid_type', {}, attribute)] }
  const text = value.normalize('NFC')
  if (FORBIDDEN.test(text.replace(ALLOWED_INVISIBLE, '')))
    return { issues: [issue(path, 'invalid_characters', {}, attribute)] }
  if (codePoints(text) > max) return { issues: [issue(path, 'too_long', { max }, attribute)] }
  return { value: text }
}

/**
 * The number of code points (what a person counts as characters, near enough).
 *
 * @example
 * codePoints('👍') // 1
 */
export function codePoints(text: string): number {
  let count = 0
  for (const _ of text) count += 1
  return count
}

/** The most `{` a stored message may hold. */
export const MAX_BRACES = 64

/** The deepest brace nesting a stored message may use (a plural inside a plural, with arguments). */
export const MAX_BRACE_DEPTH = 6

/** The most characters the tolerant scan visits (code templates are trusted, but bounded anyway). */
const MAX_STEPS = 200_000

/**
 * The placeholder names a message template uses (`{name}` and `{name, plural, …}`, at any depth),
 * following the framework formatter's grammar: text inside a plural branch is literal, `#` is not
 * a placeholder, and a malformed brace is literal text. Bounded: a pathological template stops
 * after a fixed number of steps.
 *
 * @example
 * placeholdersOf('{count, plural, one {# item} other {# items}} for {name}') // Set { 'count', 'name' }
 */
export function placeholdersOf(template: string): ReadonlySet<string> {
  const names = new Set<string>()
  scanNodes(
    { src: template, pos: 0, state: { strict: false, failed: false, steps: 0 } },
    0,
    false,
    names,
  )
  return names
}

/**
 * Parse a template in one forward pass, refusing anything the tolerant grammar would treat as
 * literal text: every `{` must open a valid argument, every `}` must close one, and the template
 * stays within {@link MAX_BRACES} and {@link MAX_BRACE_DEPTH}. Returns the placeholder names, or
 * `undefined` when the template is not strictly well-formed.
 *
 * **Why:** a stored value is rendered on every request, so only templates with one clear reading
 * are kept: no stray braces for the formatter to treat as text, and a bounded size and depth.
 *
 * @example
 * strictPlaceholders('{n, plural, one {# item} other {# items}}') // Set { 'n' }
 * strictPlaceholders('{ unclosed') // undefined
 */
export function strictPlaceholders(template: string): ReadonlySet<string> | undefined {
  let braces = 0
  let depth = 0
  for (const ch of template) {
    if (ch === '{') {
      braces += 1
      depth += 1
      if (braces > MAX_BRACES || depth > MAX_BRACE_DEPTH) return undefined
    } else if (ch === '}') {
      depth -= 1
      if (depth < 0) return undefined
    }
  }
  if (depth !== 0) return undefined
  const names = new Set<string>()
  const cursor: Cursor = { src: template, pos: 0, state: { strict: true, failed: false, steps: 0 } }
  scanNodes(cursor, 0, false, names)
  return cursor.state.failed ? undefined : names
}

interface ScanState {
  readonly strict: boolean
  failed: boolean
  steps: number
}

interface Cursor {
  readonly src: string
  pos: number
  readonly state: ScanState
}

function scanNodes(cursor: Cursor, depth: number, inBranch: boolean, names: Set<string>): void {
  const { state } = cursor
  while (cursor.pos < cursor.src.length && !state.failed) {
    state.steps += 1
    if (state.steps > MAX_STEPS) {
      state.failed = true
      return
    }
    const ch = cursor.src[cursor.pos]
    if (ch === '}') {
      if (inBranch) return
      if (state.strict) {
        state.failed = true
        return
      }
    }
    if (ch === '{') {
      const start = cursor.pos
      if (depth >= MAX_DEPTH || !scanArgument(cursor, depth, names)) {
        if (state.strict) {
          state.failed = true
          return
        }
        cursor.pos = start + 1
      }
      continue
    }
    cursor.pos += 1
  }
}

function scanArgument(cursor: Cursor, depth: number, names: Set<string>): boolean {
  const { src } = cursor
  const close = src.indexOf('}', cursor.pos)
  const comma = src.indexOf(',', cursor.pos)
  if (close === -1) return false
  if (comma === -1 || comma > close) {
    const name = src.slice(cursor.pos + 1, close).trim()
    if (!IDENT.test(name)) return false
    names.add(name)
    cursor.pos = close + 1
    return true
  }
  const name = src.slice(cursor.pos + 1, comma).trim()
  if (!IDENT.test(name)) return false
  const typeEnd = src.indexOf(',', comma + 1)
  if (typeEnd === -1 || src.slice(comma + 1, typeEnd).trim() !== 'plural') return false
  const found = new Set<string>([name])
  let pos = typeEnd + 1
  for (;;) {
    while (pos < src.length && /\s/.test(src[pos] ?? '')) pos += 1
    if (src[pos] === '}') {
      for (const item of found) names.add(item)
      cursor.pos = pos + 1
      return true
    }
    const selector = /^(?:=\d+|zero|one|two|few|many|other)\s*\{/.exec(src.slice(pos, pos + 32))
    if (selector === null) return false
    const branch: Cursor = { src, pos: pos + selector[0].length, state: cursor.state }
    scanNodes(branch, depth + 1, true, found)
    if (cursor.state.failed || src[branch.pos] !== '}') return false
    pos = branch.pos + 1
  }
}

/**
 * Does the template contain HTML a person did not allow? With `allowInline`, the six inline tags
 * (`<b> <strong> <i> <em> <code> <br>`, no attributes) are accepted and anything else is not.
 *
 * @example
 * hasForbiddenHtml('Hi <img src=x onerror=alert(1)>', false) // true
 */
export function hasForbiddenHtml(value: string, allowInline: boolean): boolean {
  const rest = allowInline ? value.replace(SAFE_TAGS, '') : value
  return HTML_START.test(rest)
}

/** What {@link checkMessage} needs. */
export interface MessageRules {
  /** The source template the placeholders are compared with (`undefined`: unknown key). */
  readonly source: string | undefined
  readonly max: number
  /** Key prefixes allowed the inline tag set. */
  readonly html: readonly string[]
}

/**
 * Check a catalog string for `key`. Returns the NFC value or every issue found.
 *
 * @example
 * checkMessage('invoices.created', 'Facture {number} créée.', ['value'], { source: 'Invoice {number} created.', max: 2000, html: [] })
 */
export function checkMessage(
  key: string,
  value: unknown,
  path: readonly (string | number)[],
  rules: MessageRules,
): { readonly value: string } | { readonly issues: readonly ValidationIssue[] } {
  const text = checkText(value, path, rules.max)
  if ('issues' in text) return text
  const issues: ValidationIssue[] = []
  if (hasForbiddenHtml(text.value, matchesPrefix(key, rules.html)))
    issues.push(issue(path, 'html_not_allowed'))
  // The strict parse first (see strictPlaceholders), then the framework's own formatter.
  const got = strictPlaceholders(text.value)
  if (got === undefined || formatMessage(text.value, {}, 'en').malformed) {
    issues.push(issue(path, 'malformed_message'))
    return { issues }
  }
  if (rules.source !== undefined) {
    const expected = placeholdersOf(rules.source)
    const missing = [...expected].filter((name) => !got.has(name)).sort()
    const unknown = [...got].filter((name) => !expected.has(name)).sort()
    // Names come from the source template (ours) or are refused ones; only the expected names are
    // echoed, so a request can never put its own text into an issue message.
    if (missing.length > 0)
      issues.push(issue(path, 'placeholder_missing', { names: braces(missing) }))
    if (unknown.length > 0)
      issues.push(issue(path, 'placeholder_unknown', { count: unknown.length }))
  }
  return issues.length > 0 ? { issues } : { value: text.value }
}

function braces(names: readonly string[]): string {
  return names
    .slice(0, 10)
    .map((name) => `{${name}}`)
    .join(', ')
}

/** What {@link checkLocale} needs. */
export interface LocaleRules {
  readonly locales: readonly string[]
  readonly fallbackLocale: string
  /** Refuse the fallback (source) locale (model translations). */
  readonly refuseSource?: boolean
}

/**
 * Check a locale: a valid BCP 47 tag, canonicalised, listed in `locales`.
 *
 * @example
 * checkLocale('pt-br', ['locale'], { locales: ['en', 'pt-BR'], fallbackLocale: 'en' }) // { value: 'pt-BR' }
 */
export function checkLocale(
  value: unknown,
  path: readonly (string | number)[],
  rules: LocaleRules,
): { readonly value: string } | { readonly issues: readonly ValidationIssue[] } {
  const canonical = canonicalOrUndefined(value)
  if (canonical === undefined) return { issues: [issue(path, 'invalid_locale', {}, 'locale')] }
  if (!rules.locales.includes(canonical))
    return { issues: [issue(path, 'locale_not_allowed', {}, 'locale')] }
  if (rules.refuseSource === true && canonical === rules.fallbackLocale)
    return { issues: [issue(path, 'source_locale', {}, 'locale')] }
  return { value: canonical }
}

/**
 * The canonical form of a locale string, or `undefined` when it isn't one.
 *
 * @example
 * canonicalOrUndefined('EN-us') // 'en-US'
 */
export function canonicalOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && LOCALE_SHAPE.test(value) ? canonicalLocale(value) : undefined
}
