/**
 * The code side of resolution (RFC §4.2): which keys exist, what their source string is, and
 * whether the code catalogs translate a key into a locale.
 *
 * The framework's `Messages` can resolve a key but cannot list keys or read a single locale layer
 * (RFC §11 gap 5). So, through its public contract only:
 *
 * - **the key list** is `missingKeys('und')`: by contract every key the fallback locale defines in
 *   any layer, since no catalog defines `und`;
 * - **"the code translates key into L"** is "key is not in `missingKeys(L)`", which by contract
 *   counts `L` and its base language;
 * - apps add sources the server doesn't load itself (the ui's English catalog, say) with
 *   {@link SourceCatalog.register}.
 *
 * **Keys the framework renders are not overridable** (RFC §4.2): validation issue messages
 * (`validation.*`) and the problem catalog (`errors.*`) appear in every server `Problem`, which
 * the framework renders from its own catalogs. An override would reach the bundle but never
 * those responses, so one key would read two ways (D22). They are left out of {@link keys} (so
 * `set`, `import`, `missing()` and the screens never see them) and served in the bundle from code
 * only ({@link SourceCatalog.frameworkKeys}).
 *
 * Everything is computed once per locale and kept in process: the code catalogs don't change
 * while the app runs. {@link SourceCatalog.register} clears what was computed.
 *
 * @module
 */
import {
  baseLanguage,
  canonicalLocale,
  type MessageCatalog,
  type Messages,
} from '@strutvane/framework/core'
import { TranslationsError } from './errors.ts'
import { CATALOG_KEY } from './names.ts'

/** A locale no catalog defines, so `missingKeys` of it lists every key (see the module docs). */
export const NO_LOCALE = 'und'

/** Key prefixes the framework renders itself (see the module docs). */
export const FRAMEWORK_RENDERED_PREFIXES: readonly string[] = Object.freeze([
  'errors.',
  'validation.',
])

/**
 * Does the framework render `key` into its own responses (so it can't be overridden in 0.1)?
 *
 * @example
 * isFrameworkRendered('validation.required') // true
 */
export function isFrameworkRendered(key: string): boolean {
  return FRAMEWORK_RENDERED_PREFIXES.some((prefix) => key.startsWith(prefix))
}

/**
 * The code catalogs, as this package reads them.
 *
 * @example
 * const catalog = new SourceCatalog(() => app.make(MessagesToken), 'en')
 * catalog.source('invoices.created') // 'Invoice {number} created.'
 */
export class SourceCatalog {
  readonly #messages: () => Messages
  readonly #fallback: string
  /** Registered sources: locale → key → template. */
  readonly #extra = new Map<string, Map<string, string>>()
  #keys: readonly string[] | undefined
  #frameworkKeys: readonly string[] | undefined
  #keySet: ReadonlySet<string> | undefined
  readonly #missing = new Map<string, ReadonlySet<string>>()

  constructor(messages: () => Messages, fallback: string) {
    this.#messages = messages
    this.#fallback = fallback
  }

  /** The source (fallback) locale. */
  get fallback(): string {
    return this.#fallback
  }

  /**
   * Add source catalogs (from `defineMessages`), for keys the server's own catalogs don't have.
   * Keys that are not catalog keys, and values that are not strings, are refused.
   *
   * @throws TranslationsError `translations_invalid_config`
   * @example
   * catalog.register([defineMessages('en', { 'ui.list.empty': 'Nothing here yet.' })])
   */
  register(catalogs: readonly MessageCatalog[]): void {
    for (const catalog of catalogs) {
      const locale =
        typeof catalog?.locale === 'string' ? canonicalLocale(catalog.locale) : undefined
      const messages: unknown = catalog?.messages
      if (locale === undefined || typeof messages !== 'object' || messages === null)
        throw invalidSource()
      const target = this.#extra.get(locale) ?? new Map<string, string>()
      for (const [key, value] of Object.entries(messages)) {
        if (!CATALOG_KEY.test(key) || typeof value !== 'string') throw invalidSource()
        target.set(key, value)
      }
      this.#extra.set(locale, target)
    }
    this.#keys = undefined
    this.#frameworkKeys = undefined
    this.#keySet = undefined
    this.#missing.clear()
  }

  /** Every overridable key, sorted (never a key the framework renders). */
  keys(): readonly string[] {
    if (this.#keys === undefined) {
      const all = new Set<string>()
      const rendered = new Set<string>()
      const candidates = [
        ...this.#messages().missingKeys(NO_LOCALE),
        ...(this.#extra.get(this.#fallback)?.keys() ?? []),
      ]
      for (const key of candidates) {
        if (!CATALOG_KEY.test(key)) continue
        if (isFrameworkRendered(key)) rendered.add(key)
        else all.add(key)
      }
      this.#keys = Object.freeze([...all].sort())
      this.#frameworkKeys = Object.freeze([...rendered].sort())
      this.#keySet = new Set(this.#keys)
    }
    return this.#keys
  }

  /**
   * The keys the framework renders itself, sorted: in the bundle from code only, never overridable.
   *
   * @example
   * catalog.frameworkKeys() // ['errors.not_found.title', …, 'validation.required', …]
   */
  frameworkKeys(): readonly string[] {
    this.keys()
    return this.#frameworkKeys ?? []
  }

  /** Is `key` overridable (a key of the source locale)? */
  has(key: string): boolean {
    this.keys()
    return this.#keySet?.has(key) === true
  }

  /** The source template of a key (its template in the fallback locale). */
  source(key: string): string | undefined {
    if (!this.has(key)) return undefined
    const messages = this.#messages()
    return (
      messages.resolve(key, { locale: this.#fallback }) ?? this.#extra.get(this.#fallback)?.get(key)
    )
  }

  /** Do the code catalogs translate `key` into `locale` or its base language? */
  covers(key: string, locale: string): boolean {
    let missing = this.#missing.get(locale)
    if (missing === undefined) {
      missing = new Set(this.#messages().missingKeys(locale))
      this.#missing.set(locale, missing)
    }
    if (this.#messages().has(key, { locale: this.#fallback }) && !missing.has(key)) return true
    return (
      this.#extra.get(locale)?.has(key) === true ||
      this.#extra.get(baseLanguage(locale))?.has(key) === true
    )
  }

  /** The code's template for `key` in `locale`, following the framework's own chain. */
  code(key: string, locale: string): string | undefined {
    const messages = this.#messages()
    const own = messages.resolve(key, { locale })
    if (own !== undefined) return own
    for (const candidate of [locale, baseLanguage(locale), this.#fallback]) {
      const hit = this.#extra.get(candidate)?.get(key)
      if (hit !== undefined) return hit
    }
    return undefined
  }
}

function invalidSource(): TranslationsError {
  return new TranslationsError('translations_invalid_config', {
    message:
      "registerSource() was given something that is not a message catalog of key: 'text' pairs.",
    hint: "Build catalogs with defineMessages('en', { 'some.key': 'Text' }) from @strutvane/framework/core.",
  })
}
