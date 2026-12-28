/**
 * `@strutvane/translations`: database-backed UI strings and translatable model content for
 * Strutvane apps, in the spirit of spatie/laravel-translation-loader and spatie/laravel-translatable.
 * Most apps only need the provider (`@strutvane/translations/provider`, listed by the installer),
 * their languages in `config/translations.ts`, and, in app code:
 *
 * ```ts
 * import { translations, whereTranslation } from '@strutvane/translations'
 * await translations().t('invoices.created', { number: 'F-12' }, { locale: 'fr' })
 * await translations().setTranslations(post, 'fr', { title: 'Bonjour' })
 * const posts = await whereTranslation(Post.query(), 'title', { startsWith: 'Bon' }, { locale: 'fr' }).get()
 * ```
 *
 * Translated text is data, not markup: render it escaped (the framework's `escapeHtml`, re-exported
 * here, or your UI framework's text binding).
 *
 * The other exports are the building blocks, for custom setups and tests.
 *
 * @module
 */
export { escapeHtml } from '@strutvane/framework'
export { allowed, PERMISSION_TIMEOUT_MS, readableFields, scopeOf } from './access.ts'
export {
  cacheKey,
  type Dictionary,
  OverrideCache,
  type OverrideScope,
  readDictionary,
} from './cache.ts'
export {
  FRAMEWORK_RENDERED_PREFIXES,
  isFrameworkRendered,
  SourceCatalog,
} from './catalog.ts'
export { type CommandOptions, MAX_FILE_BYTES, translationCommands } from './commands.ts'
export {
  ContentTranslations,
  MAX_BATCH,
  type RecordRef,
  type TranslationMap,
} from './content.ts'
export {
  ISSUE_MESSAGES,
  invalid,
  isDatabaseFailure,
  issue,
  isTranslationsError,
  MAX_ISSUES,
  PROBLEMS,
  TranslationsError,
  type TranslationsErrorCode,
  type TranslationsProblem,
} from './errors.ts'
export { createHandlers, type HandlerOptions, type TranslationsHandlers } from './http/handlers.ts'
export { TRANSLATIONS_MESSAGES, TRANSLATIONS_MESSAGES_EN } from './messages.ts'
export {
  CATALOG_KEY,
  isInternalTable,
  OVERRIDES_TABLE,
  parseRef,
  refOf,
  sideTableFor,
  TENANT_OVERRIDES_TABLE,
} from './names.ts'
export type { ModelClassLike } from './orm.ts'
export {
  MAX_MATCH_LENGTH,
  MAX_SORT,
  sortByTranslation,
  type TranslatableQuery,
  type TranslationConstraint,
  type TranslationMatch,
  whereTranslation,
} from './query.ts'
export {
  assertNoHiddenFields,
  type CatalogEntryLike,
  type CatalogLike,
  catalogOf,
  hiddenFieldsOf,
  type RecordSource,
  type RecordSourceKind,
  RecordSources,
} from './records.ts'
export { type LocaleOverrides, lookupLocales, type Origin, resolveTemplate } from './resolve.ts'
export {
  MISSING_SCREEN_ID,
  missingScreen,
  PACKAGE_NAME,
  STRINGS_SCREEN_ID,
  screenRegistrations,
  stringsScreen,
} from './screens.ts'
export { TranslationService } from './service.ts'
export {
  CONFIG_KEY,
  DEFAULT_PATH,
  LIMITS,
  resolveSettings,
  type TranslatableSettings,
  type TranslationsSettings,
} from './settings.ts'
export { type OverrideRecord, OverrideStore } from './store.ts'
export {
  type Bundle,
  DEFAULT_PAGE_SIZE,
  type ExportFile,
  type ImportFile,
  type ImportResult,
  MAX_PAGE_SIZE,
  type Page,
  type ScopeName,
  type StringDetail,
  type StringRow,
  StringTranslations,
} from './strings.ts'
export { TranslationServiceToken } from './tokens.ts'
export { translations } from './translations.ts'
export {
  checkLocale,
  checkMessage,
  checkText,
  codePoints,
  hasForbiddenHtml,
  placeholdersOf,
} from './validate.ts'
