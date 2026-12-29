/**
 * `TranslationService`: what `translations()` returns. One facade over the two halves of the
 * package, so app code imports one thing:
 *
 * - UI strings ({@link StringTranslations}): `t`, `bundle`, `set`, `forget`, `overrides`,
 *   `missing`, `import`, `export`, `registerSource`;
 * - model content ({@link ContentTranslations}): `translationsOf`, `translate`,
 *   `withTranslations`, `setTranslations`, `forgetTranslations` (and, on framework 0.5.8 only,
 *   the deprecated `register`).
 *
 * App code is trusted like the ORM: the service checks no permissions (the HTTP layer does), but
 * always runs in the caller's tenant scope and always validates values.
 *
 * @module
 */
import type { MessageCatalog, MessageParam } from '@strutvane/framework/core'
import type { ContentTranslations, RecordRef, TranslationMap } from './content.ts'
import type { ModelClassLike } from './orm.ts'
import type { TranslationsSettings } from './settings.ts'
import type { OverrideRecord } from './store.ts'
import type {
  Bundle,
  ExportFile,
  ImportFile,
  ImportResult,
  ScopeName,
  StringTranslations,
} from './strings.ts'

/**
 * The service (see the module docs).
 *
 * @example
 * await translations().t('invoices.created', { number: 'F-12' }, { locale: 'fr' })
 */
export class TranslationService {
  /** The resolved settings. */
  readonly settings: TranslationsSettings
  /** The string half (for the HTTP layer and custom setups). */
  readonly strings: StringTranslations
  /** The content half (for the HTTP layer and custom setups). */
  readonly content: ContentTranslations

  constructor(
    settings: TranslationsSettings,
    strings: StringTranslations,
    content: ContentTranslations,
  ) {
    this.settings = settings
    this.strings = strings
    this.content = content
  }

  /**
   * A string resolved over the code catalogs and formatted (RFC §4.1).
   *
   * @example
   * await translations().t('nav.home', {}, { locale: 'fr' })
   */
  t(
    key: string,
    params?: Readonly<Record<string, MessageParam | undefined>>,
    options?: { readonly locale?: string },
  ): Promise<string> {
    return this.strings.t(key, params, options)
  }

  /**
   * The bundle of a locale (RFC §7.4).
   *
   * @example
   * const { messages } = await translations().bundle('fr')
   */
  bundle(locale: string): Promise<Bundle> {
    return this.strings.bundle(locale)
  }

  /**
   * Set one override, validated (RFC §5.4).
   *
   * @example
   * await translations().set('fr', 'nav.home', 'Accueil')
   */
  set(
    locale: string,
    key: string,
    value: string,
    options?: { readonly scope?: ScopeName },
  ): Promise<OverrideRecord> {
    return this.strings.set(locale, key, value, options)
  }

  /**
   * Remove one override; `false` when there was none.
   *
   * @example
   * await translations().forget('fr', 'nav.home')
   */
  forget(locale: string, key: string, options?: { readonly scope?: ScopeName }): Promise<boolean> {
    return this.strings.forget(locale, key, options)
  }

  /**
   * The stored overrides of a scope and locale.
   *
   * @example
   * await translations().overrides('fr')
   */
  overrides(locale: string, options?: { readonly scope?: ScopeName }): Promise<OverrideRecord[]> {
    return this.strings.overrides(locale, options)
  }

  /**
   * Keys `locale` still lacks (RFC §5.1).
   *
   * @example
   * await translations().missing('pt-BR')
   */
  missing(locale: string): Promise<readonly string[]> {
    return this.strings.missing(locale)
  }

  /**
   * Import a flat JSON file, all or nothing (RFC §6).
   *
   * @example
   * await translations().import({ locale: 'fr', messages: { 'nav.home': 'Accueil' } })
   */
  import(
    file: ImportFile,
    options?: {
      readonly scope?: ScopeName
      readonly mode?: 'merge' | 'replace'
      readonly dryRun?: boolean
    },
  ): Promise<ImportResult> {
    return this.strings.import(file, options)
  }

  /**
   * Export a scope's overrides, or every bundle key with `effective`.
   *
   * @example
   * await translations().export('fr', { effective: true })
   */
  export(
    locale: string,
    options?: { readonly scope?: ScopeName; readonly effective?: boolean },
  ): Promise<ExportFile> {
    return this.strings.export(locale, options)
  }

  /**
   * More source catalogs (keys the server's own catalogs don't have), in a provider's `boot()`.
   *
   * @example
   * translations().registerSource([defineMessages('en', { 'ui.list.empty': 'Nothing here yet.' })])
   */
  registerSource(catalogs: readonly MessageCatalog[]): void {
    this.strings.catalog.register(catalogs)
  }

  /**
   * Load `{ table, id }` references of a table through the app's own class (its global scopes and
   * connection), in a provider's `boot()`. Framework 0.5.8 only.
   *
   * @deprecated Framework 0.6's `ModelCatalogToken` replaces it (RFC-0029 §6.4): with the catalog
   * bound, the framework's class for the table is used and registrations are ignored with a
   * warning. Removed once the framework ships the catalog.
   * @throws TranslationsError `translations_not_translatable` (an unlisted table),
   *   `translations_invalid_config` (a class that hides a listed field)
   * @example
   * translations().register(Post)
   */
  register(model: ModelClassLike): void {
    this.content.register(model)
  }

  /**
   * A record's translations, every locale.
   *
   * @example
   * await translations().translationsOf(post)
   */
  translationsOf(record: RecordRef): Promise<TranslationMap> {
    return this.content.translationsOf(record)
  }

  /**
   * The record with each translatable field resolved for a locale.
   *
   * @example
   * await translations().translate(post, { locale: 'fr' })
   */
  translate(
    record: RecordRef,
    options?: { readonly locale?: string },
  ): Promise<Record<string, unknown>> {
    return this.content.translate(record, options)
  }

  /**
   * {@link translate} for a list.
   *
   * @example
   * await translations().withTranslations(posts, { locale: 'fr' })
   */
  withTranslations(
    records: readonly RecordRef[],
    options?: { readonly locale?: string },
  ): Promise<Record<string, unknown>[]> {
    return this.content.withTranslations(records, options)
  }

  /**
   * Set translations of a record in one locale (`null` removes a field).
   *
   * @example
   * await translations().setTranslations(post, 'fr', { title: 'Bonjour' })
   */
  setTranslations(
    record: RecordRef,
    locale: string,
    fields: Readonly<Record<string, string | null>>,
  ): Promise<TranslationMap> {
    return this.content.setTranslations(record, locale, fields)
  }

  /**
   * Remove a record's translations in one locale, or every locale.
   *
   * @example
   * await translations().forgetTranslations(post, 'fr')
   */
  forgetTranslations(record: RecordRef, locale?: string): Promise<number> {
    return this.content.forgetTranslations(record, locale)
  }
}
