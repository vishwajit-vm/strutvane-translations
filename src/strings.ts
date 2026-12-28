/**
 * UI string overrides (RFC §4–§6): resolution over the code catalogs, the locale bundle, writes,
 * the missing-key report, import and export, and the rows the admin screens list.
 *
 * App code is trusted like the ORM: nothing here checks permissions (the HTTP layer does), but
 * every read and write runs in the caller's tenant scope and every value is validated first.
 *
 * Failure handling: `t()` and `bundle()` never fail because of the database or the cache. A
 * missing table or a failing read falls back to the code catalogs (logged at most once a minute),
 * so a broken migration can't take every page down with it. The admin reads and every write do
 * fail (`translations_unavailable`), so nobody edits blind.
 *
 * **Tenancy is read like the runtime** (the provider resolves it at boot). A current tenant while
 * tenancy reads as off is refused (`translations_unavailable`, logged), never treated as the app
 * scope: the tenant would otherwise read and write overrides for every team.
 *
 * **Every write is one info log line** (`set`, `forget`, `import`): locale, key or count, scope,
 * tenant and actor id, never the value.
 *
 * **Rows without an override carry the boot time as `updatedAt`** (when the code catalogs were
 * loaded): the screens' list contract needs a time on every row (RFC §8).
 *
 * @module
 */
import { createHash } from 'node:crypto'
import type { Logger, ValidationIssue } from '@strutvane/framework/contracts'
import {
  baseLanguage,
  currentContext,
  formatMessage,
  type MessageParam,
} from '@strutvane/framework/core'
import { currentTenant } from '@strutvane/framework/database'
import type { Dictionary, OverrideCache, OverrideScope, UpdateTimes } from './cache.ts'
import { isFrameworkRendered, type SourceCatalog } from './catalog.ts'
import { errorName, invalid, issue, MAX_ISSUES, TranslationsError } from './errors.ts'
import { CATALOG_KEY, refOf } from './names.ts'
import { type LocaleOverrides, lookupLocales, type Origin, resolveTemplate } from './resolve.ts'
import { isPlainObject, matchesPrefix, type TranslationsSettings } from './settings.ts'
import type { OverrideRecord, OverrideStore } from './store.ts'
import { canonicalOrUndefined, checkLocale, checkMessage, placeholdersOf } from './validate.ts'

/** Which overrides a write or a scoped read touches. Default: the tenant's when one is current. */
export type ScopeName = 'app' | 'tenant'

/** The default and largest page of the strings and missing lists. */
export const DEFAULT_PAGE_SIZE = 50
export const MAX_PAGE_SIZE = 100

/** The shortest interval between two "fell back to code" warnings. */
const WARN_EVERY_MS = 60_000

/**
 * A locale bundle (RFC §7.4).
 *
 * @example
 * const bundle: Bundle = { locale: 'fr', messages: { 'nav.home': 'Accueil' }, etag: '"…"' }
 */
export interface Bundle {
  readonly locale: string
  readonly messages: Readonly<Record<string, string>>
  /** A strong ETag over the serialised body. */
  readonly etag: string
  /** The serialised body (`{ locale, messages }`), as the ETag was computed over it. */
  readonly body: string
}

/**
 * One row of the strings list.
 *
 * @example
 * const row: StringRow = { ref: 'fr~nav.home', key: 'nav.home', locale: 'fr', value: 'Accueil', origin: 'app', overridden: true, updatedAt: '2026-12-29T10:00:00.000Z' }
 */
export interface StringRow {
  readonly ref: string
  readonly key: string
  readonly locale: string
  readonly value: string
  readonly origin: Origin
  /** An override of exactly this locale exists in a scope the caller reads. */
  readonly overridden: boolean
  /** When an override of this row last changed, else when the app booted (ISO 8601). */
  readonly updatedAt: string
}

/**
 * The detail of one (locale, key).
 *
 * @example
 * const detail = await strings.detail('fr', 'nav.home')
 */
export interface StringDetail extends StringRow {
  readonly source: string
  readonly code: string | null
  readonly app: string | null
  readonly tenant: string | null
  readonly placeholders: readonly string[]
}

/** A page of a list. */
export interface Page<T> {
  readonly data: readonly T[]
  readonly limit: number
  readonly nextCursor: string | null
}

/**
 * An import file (RFC §6).
 *
 * @example
 * const file: ImportFile = { locale: 'fr', messages: { 'nav.home': 'Accueil' } }
 */
export interface ImportFile {
  readonly locale: unknown
  readonly messages: unknown
}

/** What an import did (or, with `dryRun`, would do). */
export interface ImportResult {
  readonly locale: string
  readonly scope: ScopeName
  readonly written: number
  readonly removed: number
  readonly dryRun: boolean
}

/**
 * An export file.
 *
 * @example
 * const file: ExportFile = { locale: 'fr', scope: 'app', messages: { 'nav.home': 'Accueil' } }
 */
export interface ExportFile {
  readonly locale: string
  readonly scope: ScopeName
  readonly messages: Readonly<Record<string, string>>
}

/** What {@link StringTranslations} needs. */
export interface StringOptions {
  readonly settings: TranslationsSettings
  readonly catalog: SourceCatalog
  readonly store: OverrideStore
  readonly cache?: OverrideCache
  /** Does the app use tenancy? Read per call: the provider resolves it at boot. */
  readonly tenancy: () => boolean
  /** When the app booted (epoch ms): the `updatedAt` of rows without an override. */
  readonly bootedAt?: () => number
  /** Runs `work` once the current transaction commits (at once outside one). */
  readonly afterCommit: (work: () => Promise<void>) => Promise<void>
  readonly logger?: Logger
  readonly now?: () => number
}

/**
 * The string side of the service (see the module docs).
 *
 * @example
 * await strings.t('invoices.created', { number: 'F-12' }, { locale: 'fr' })
 */
export class StringTranslations {
  readonly #o: StringOptions
  #lastWarn = Number.NEGATIVE_INFINITY
  #lastTenantWarn = Number.NEGATIVE_INFINITY

  constructor(options: StringOptions) {
    this.#o = options
  }

  /** The source catalog (to register more sources). */
  get catalog(): SourceCatalog {
    return this.#o.catalog
  }

  /**
   * The scope a write or scoped read uses.
   *
   * @throws TranslationsError `translations_tenant_required`
   */
  scope(requested?: ScopeName): OverrideScope {
    const tenant = this.#tenant()
    if (requested === 'app') return { kind: 'app' }
    if (requested === 'tenant' || tenant !== undefined) {
      if (tenant === undefined) throw new TranslationsError('translations_tenant_required')
      return { kind: 'tenant', tenant }
    }
    return { kind: 'app' }
  }

  /**
   * The resolved, formatted string (RFC §4.1). An invalid locale reads as the fallback; a key no
   * layer defines renders as the key itself (visible, never empty).
   *
   * @example
   * await strings.t('nav.home', {}, { locale: 'fr' }) // 'Accueil'
   */
  async t(
    key: string,
    params: Readonly<Record<string, MessageParam | undefined>> = {},
    options: { readonly locale?: string } = {},
  ): Promise<string> {
    const locale = this.#readLocale(options.locale)
    if (isFrameworkRendered(key)) {
      // Code only: the framework renders these keys itself, so no override may reword them.
      const code = this.#o.catalog.code(key, locale)
      return code === undefined ? key : formatMessage(code, params, locale).text
    }
    const loaded = await this.#loaded(locale, true)
    const { template } = resolveTemplate(key, locale, this.#o.catalog, (l) => loaded.get(l))
    return template === undefined ? key : formatMessage(template, params, locale).text
  }

  /**
   * The bundle of a locale listed in `locales`: every key matching `include` (default
   * `bundle.include`), resolved for the caller.
   *
   * @throws TranslationsError `translations_not_found` for a locale that isn't listed
   * @example
   * const { messages, etag } = await strings.bundle('fr')
   */
  async bundle(
    locale: string,
    include: readonly string[] = this.#o.settings.bundle.include,
  ): Promise<Bundle> {
    const canonical = canonicalOrUndefined(locale)
    if (canonical === undefined || !this.#o.settings.locales.includes(canonical))
      throw new TranslationsError('translations_not_found')
    const loaded = await this.#loaded(canonical, true)
    const messages: Record<string, string> = {}
    for (const key of this.#o.catalog.keys()) {
      if (!matchesPrefix(key, include)) continue
      const { template } = resolveTemplate(key, canonical, this.#o.catalog, (l) => loaded.get(l))
      if (template !== undefined) messages[key] = template
    }
    // The keys the framework renders: from code only (never overridable, RFC §4.2).
    for (const key of this.#o.catalog.frameworkKeys()) {
      if (!matchesPrefix(key, include)) continue
      const template = this.#o.catalog.code(key, canonical)
      if (template !== undefined) messages[key] = template
    }
    const body = JSON.stringify({ locale: canonical, messages })
    const etag = `"${createHash('sha256').update(body).digest('base64url')}"`
    return { locale: canonical, messages, etag, body }
  }

  /**
   * Set one override (validated: RFC §5.4).
   *
   * @throws TranslationsError `translations_validation_failed`, `translations_tenant_required`
   * @example
   * await strings.set('fr', 'nav.home', 'Accueil')
   */
  async set(
    locale: string,
    key: string,
    value: unknown,
    options: { readonly scope?: ScopeName; readonly by?: string | null } = {},
  ): Promise<OverrideRecord> {
    const scope = this.scope(options.scope)
    const checked = this.checkEntry(locale, key, value, ['value'])
    if ('issues' in checked) throw invalid(checked.issues)
    const by = options.by ?? actorId()
    const record = await this.#o.store.upsert(scope, checked.locale, key, checked.value, by)
    await this.#invalidate(scope, checked.locale)
    this.#logWrite('translations: override set', scope, by, { locale: checked.locale, key })
    return record
  }

  /**
   * Remove one override of the scope; `false` when there was none.
   *
   * @example
   * await strings.forget('fr', 'nav.home')
   */
  async forget(
    locale: string,
    key: string,
    options: { readonly scope?: ScopeName; readonly by?: string | null } = {},
  ): Promise<boolean> {
    const scope = this.scope(options.scope)
    const canonical = this.#writableLocale(locale)
    if (!CATALOG_KEY.test(key)) return false
    const removed = await this.#o.store.remove(scope, canonical, key)
    if (removed) {
      await this.#invalidate(scope, canonical)
      this.#logWrite('translations: override removed', scope, options.by ?? actorId(), {
        locale: canonical,
        key,
      })
    }
    return removed
  }

  /**
   * The stored overrides of a scope and locale.
   *
   * @example
   * await strings.overrides('fr', { scope: 'app' })
   */
  async overrides(
    locale: string,
    options: { readonly scope?: ScopeName } = {},
  ): Promise<OverrideRecord[]> {
    return this.#o.store.rows(this.scope(options.scope), this.#writableLocale(locale))
  }

  /**
   * Keys of the source that neither the code nor an override (the app's, or the current tenant's)
   * translates into `locale` or its base language, sorted. Empty for the source locale.
   *
   * @example
   * await strings.missing('pt-BR')
   */
  async missing(locale: string): Promise<readonly string[]> {
    const canonical = this.#writableLocale(locale)
    if (canonical === this.#o.catalog.fallback) return []
    const loaded = await this.#loaded(canonical, false)
    const levels = [...new Set([canonical, baseLanguage(canonical)])].filter(
      (l) => l !== this.#o.catalog.fallback,
    )
    return this.#o.catalog.keys().filter((key) => {
      if (this.#o.catalog.covers(key, canonical)) return false
      return !levels.some((l) => {
        const found = loaded.get(l)
        return (
          found !== undefined &&
          (Object.hasOwn(found.app, key) ||
            (found.tenant !== undefined && Object.hasOwn(found.tenant, key)))
        )
      })
    })
  }

  /**
   * One page of the strings list for a locale (keys sorted; `q` is a key prefix; `cursor` the
   * last key of the previous page).
   *
   * @example
   * await strings.list({ locale: 'fr', q: 'nav.', limit: 50 })
   */
  async list(query: {
    readonly locale: string
    readonly q?: string
    readonly overridden?: boolean
    readonly cursor?: string
    readonly limit?: number
  }): Promise<Page<StringRow>> {
    const locale = this.#writableLocale(query.locale)
    const limit = query.limit ?? DEFAULT_PAGE_SIZE
    const loaded = await this.#loaded(locale, false)
    const times = await this.#times(locale)
    const data: StringRow[] = []
    let next: string | null = null
    for (const key of this.#o.catalog.keys()) {
      if (query.q !== undefined && !key.startsWith(query.q)) continue
      if (query.cursor !== undefined && key <= query.cursor) continue
      const row = this.#row(key, locale, loaded, times)
      if (query.overridden === true && !row.overridden) continue
      if (query.overridden === false && row.overridden) continue
      if (data.length === limit) {
        next = data.at(-1)?.key ?? null
        break
      }
      data.push(row)
    }
    return { data, limit, nextCursor: next }
  }

  /**
   * The detail of one (locale, key).
   *
   * @throws TranslationsError `translations_not_found` for an unknown key or locale
   * @example
   * await strings.detail('fr', 'nav.home')
   */
  async detail(locale: string, key: string): Promise<StringDetail> {
    const canonical = canonicalOrUndefined(locale)
    const source = this.#o.catalog.source(key)
    if (
      canonical === undefined ||
      !this.#o.settings.locales.includes(canonical) ||
      source === undefined
    )
      throw new TranslationsError('translations_not_found')
    const loaded = await this.#loaded(canonical, false)
    const exact = loaded.get(canonical)
    const row = this.#row(key, canonical, loaded, await this.#times(canonical))
    return {
      ...row,
      source,
      code: this.#o.catalog.code(key, canonical) ?? null,
      app: own(exact?.app, key),
      tenant: own(exact?.tenant, key),
      placeholders: [...placeholdersOf(source)].sort(),
    }
  }

  /**
   * Import a flat JSON file (RFC §6): every entry validated, nothing written if any fails.
   *
   * @throws TranslationsError `translations_validation_failed`
   * @example
   * await strings.import({ locale: 'fr', messages: { 'nav.home': 'Accueil' } }, { mode: 'merge' })
   */
  async import(
    file: ImportFile,
    options: {
      readonly scope?: ScopeName
      readonly mode?: 'merge' | 'replace'
      readonly dryRun?: boolean
      readonly by?: string | null
    } = {},
  ): Promise<ImportResult> {
    const scope = this.scope(options.scope)
    const checkedLocale = checkLocale(file.locale, ['locale'], this.#o.settings)
    const issues: ValidationIssue[] = 'issues' in checkedLocale ? [...checkedLocale.issues] : []
    const entries = Object.create(null) as Record<string, string>
    if (!isPlainObject(file.messages))
      issues.push(issue(['messages'], 'invalid_type', {}, 'messages'))
    else {
      const all = Object.entries(file.messages)
      const max = this.#o.settings.maxImportKeys
      if (all.length > max) issues.push(issue(['messages'], 'too_many', { max }))
      else
        for (const [index, [key, value]] of all.entries()) {
          if (issues.length >= MAX_ISSUES) break
          // A malformed key is input: its issue names its place in the file, never its text.
          const path = CATALOG_KEY.test(key) ? ['messages', key] : ['messages', index]
          const checked = this.#checkKeyed(key, value, path)
          if ('issues' in checked) issues.push(...checked.issues)
          else entries[key] = checked.value
        }
    }
    if (issues.length > 0 || 'issues' in checkedLocale) throw invalid(issues)
    const locale = checkedLocale.value
    const replace = options.mode === 'replace'
    if (options.dryRun === true)
      return {
        locale,
        scope: scope.kind,
        written: Object.keys(entries).length,
        removed: 0,
        dryRun: true,
      }
    const by = options.by ?? actorId()
    const result = await this.#o.store.write(scope, locale, entries, { replace, by })
    await this.#invalidate(scope, locale)
    this.#logWrite('translations: overrides imported', scope, by, {
      locale,
      written: result.written,
      removed: result.removed,
    })
    return { locale, scope: scope.kind, ...result, dryRun: false }
  }

  /**
   * Export the scope's overrides of a locale, or with `effective` every bundle key as resolved
   * for the caller.
   *
   * @example
   * await strings.export('fr', { effective: true })
   */
  async export(
    locale: string,
    options: { readonly scope?: ScopeName; readonly effective?: boolean } = {},
  ): Promise<ExportFile> {
    const scope = this.scope(options.scope)
    const canonical = this.#writableLocale(locale)
    if (options.effective === true) {
      const { messages } = await this.bundle(canonical)
      return { locale: canonical, scope: scope.kind, messages }
    }
    const messages: Record<string, string> = {}
    for (const row of await this.#o.store.rows(scope, canonical)) messages[row.key] = row.value
    return { locale: canonical, scope: scope.kind, messages }
  }

  /**
   * Check one (locale, key, value) without storing it: the locale, that the key is known, and
   * the value (RFC §5.4).
   *
   * @example
   * strings.checkEntry('fr', 'nav.home', 'Accueil', ['value'])
   */
  checkEntry(
    locale: unknown,
    key: string,
    value: unknown,
    path: readonly (string | number)[],
  ):
    | { readonly locale: string; readonly value: string }
    | { readonly issues: readonly ValidationIssue[] } {
    const checkedLocale = checkLocale(locale, ['locale'], this.#o.settings)
    if ('issues' in checkedLocale) return checkedLocale
    const checked = this.#checkKeyed(key, value, path)
    return 'issues' in checked ? checked : { locale: checkedLocale.value, value: checked.value }
  }

  #checkKeyed(
    key: string,
    value: unknown,
    path: readonly (string | number)[],
  ): { readonly value: string } | { readonly issues: readonly ValidationIssue[] } {
    if (!CATALOG_KEY.test(key)) return { issues: [issue(path, 'invalid_key', {}, 'key')] }
    const source = this.#o.catalog.source(key)
    if (source === undefined) return { issues: [issue(path, 'unknown_message')] }
    return checkMessage(key, value, path, {
      source,
      max: this.#o.settings.maxValueLength,
      html: this.#o.settings.html,
    })
  }

  #row(
    key: string,
    locale: string,
    loaded: ReadonlyMap<string, LocaleOverrides>,
    times: ReadonlyMap<string, string | null>,
  ): StringRow {
    const { template, origin } = resolveTemplate(key, locale, this.#o.catalog, (l) => loaded.get(l))
    const exact = loaded.get(locale)
    const overridden =
      exact !== undefined &&
      (Object.hasOwn(exact.app, key) ||
        (exact.tenant !== undefined && Object.hasOwn(exact.tenant, key)))
    return {
      ref: refOf(locale, key),
      key,
      locale,
      value: template ?? key,
      origin,
      overridden,
      updatedAt: times.get(key) ?? this.bootTime(),
    }
  }

  /** The latest update time per key of exactly `locale`, over the scopes the caller reads. */
  async #times(locale: string): Promise<ReadonlyMap<string, string | null>> {
    const times = new Map<string, string | null>()
    for (const scope of this.#readScopes())
      for (const [key, updatedAt] of Object.entries(await this.#scopeTimes(scope, locale))) {
        const known = times.get(key)
        if (known === undefined || (updatedAt !== null && (known === null || updatedAt > known)))
          times.set(key, updatedAt)
      }
    return times
  }

  /** One scope's update times, cached like its dictionary (the list reads them per request). */
  async #scopeTimes(scope: OverrideScope, locale: string): Promise<UpdateTimes> {
    const cached = await this.#o.cache?.getTimes(scope, locale)
    if (cached !== undefined) return cached
    const times = Object.create(null) as Record<string, string | null>
    for (const row of await this.#o.store.rows(scope, locale)) times[row.key] = row.updatedAt
    await this.#o.cache?.putTimes(scope, locale, times)
    return times
  }

  /** The overrides of every locale a lookup in `locale` reads. */
  async #loaded(locale: string, safe: boolean): Promise<ReadonlyMap<string, LocaleOverrides>> {
    const out = new Map<string, LocaleOverrides>()
    const scopes = this.#readScopes()
    const tenant = scopes.find((scope) => scope.kind === 'tenant')
    for (const l of lookupLocales(locale, this.#o.catalog.fallback)) {
      const app = await this.#dictionary({ kind: 'app' }, l, safe)
      out.set(l, {
        app,
        tenant: tenant === undefined ? undefined : await this.#dictionary(tenant, l, safe),
      })
    }
    return out
  }

  async #dictionary(scope: OverrideScope, locale: string, safe: boolean): Promise<Dictionary> {
    const cached = await this.#o.cache?.get(scope, locale)
    if (cached !== undefined) return cached
    try {
      const loaded = await this.#o.store.load(scope, locale)
      await this.#o.cache?.put(scope, locale, loaded)
      return loaded
    } catch (error) {
      if (!safe) throw error
      this.#warn(error)
      return Object.create(null) as Dictionary
    }
  }

  /**
   * The `updatedAt` of rows nobody changed: when the app booted and the code catalogs were loaded.
   *
   * @example
   * strings.bootTime() // '2026-12-29T10:00:00.000Z'
   */
  bootTime(): string {
    return new Date(this.#o.bootedAt?.() ?? 0).toISOString()
  }

  /**
   * The current tenant, when tenancy is on. A tenant while tenancy reads as off is refused: it is
   * never read as the app scope (a team would change text for every team).
   */
  #tenant(): string | undefined {
    const tenant = currentTenant()
    if (this.#o.tenancy()) return tenant
    if (tenant !== undefined) {
      // At most once a minute, like the read warning: every page would otherwise log one.
      const now = this.#o.now?.() ?? Date.now()
      if (now - this.#lastTenantWarn >= WARN_EVERY_MS) {
        this.#lastTenantWarn = now
        this.#o.logger?.warn('translations: a tenant is active but tenancy reads as off; refused', {
          hint: 'Turn tenancy on in config/tenancy.ts (enabled: true), or run the work outside a tenant.',
        })
      }
      throw new TranslationsError('translations_unavailable')
    }
    return undefined
  }

  #logWrite(
    message: string,
    scope: OverrideScope,
    by: string | null,
    fields: Readonly<Record<string, string | number>>,
  ): void {
    this.#o.logger?.info(message, {
      ...fields,
      scope: scope.kind,
      tenant: scope.kind === 'tenant' ? scope.tenant : null,
      actor: by,
    })
  }

  /** The scopes whose overrides a read sees: the app's, and the current tenant's. */
  #readScopes(): readonly OverrideScope[] {
    const tenant = this.#tenant()
    return tenant === undefined ? [{ kind: 'app' }] : [{ kind: 'app' }, { kind: 'tenant', tenant }]
  }

  #readLocale(locale: string | undefined): string {
    const canonical = locale === undefined ? undefined : canonicalOrUndefined(locale)
    return canonical ?? this.#o.catalog.fallback
  }

  #writableLocale(locale: string): string {
    const checked = checkLocale(locale, ['locale'], this.#o.settings)
    if ('issues' in checked) throw invalid(checked.issues)
    return checked.value
  }

  async #invalidate(scope: OverrideScope, locale: string): Promise<void> {
    const cache = this.#o.cache
    if (cache === undefined) return
    try {
      await this.#o.afterCommit(() => cache.forget(scope, locale))
    } catch (error) {
      this.#o.logger?.warn('translations: could not schedule a cache refresh; forgetting now', {
        error: errorName(error),
      })
      await cache.forget(scope, locale)
    }
  }

  #warn(error: unknown): void {
    const now = this.#o.now?.() ?? Date.now()
    if (now - this.#lastWarn < WARN_EVERY_MS) return
    this.#lastWarn = now
    this.#o.logger?.warn('translations: overrides could not be read; using the code catalogs', {
      error: errorName(error),
      hint: 'Run node strut migrate (node strut install:translations writes the migration).',
    })
  }
}

/** The id of the actor of the current request or job, for app code that names none. */
function actorId(): string | null {
  const id = currentContext()?.actor?.id
  return typeof id === 'string' && id !== '' ? id : null
}

function own(dictionary: Dictionary | undefined, key: string): string | null {
  if (dictionary === undefined || !Object.hasOwn(dictionary, key)) return null
  return dictionary[key] ?? null
}
