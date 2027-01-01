/**
 * `@strutvane/translations/provider`: wires translations into an app. The installer lists
 * {@link TranslationsServiceProvider} in `bootstrap/providers.ts`.
 *
 * It connects to the app only through the framework's public seams (integration map):
 *
 * - **Container tokens:** its own `TranslationServiceToken` (what `translations()` returns);
 *   `MessagesToken`, `PermissionProviderToken`, `ScreenRegistryToken`, `CacheManagerToken`,
 *   `DatabaseConnectionToken`, `LoggerToken`, `ClockToken`, `ResourceCatalogToken` (the resource
 *   name field rules are asked for) from the framework, and
 *   `ModelCatalogToken` when the framework has it (0.6+, read by name).
 * - **Messages:** its screen labels and problem texts (`app.addMessages`), and an empty catalog
 *   per listed locale, so the framework negotiates every listed locale (#14).
 * - **HTTP:** the JSON API (`app.addRoutes`, `api` group) and two screens.
 * - **Console:** `translations:table`, `:import`, `:export`, `:missing`.
 *
 * Failure scenarios:
 * - **Invalid `config/translations.ts`:** the boot fails naming the setting. So does a
 *   `fallbackLocale` other than the framework's message fallback locale, an app catalog that
 *   defines `und` (the key list relies on no catalog defining it), and a `plainRows` table whose
 *   class hides a listed field.
 * - **Framework 0.5.8 (no model catalog):** the model routes answer `404`, one warning at boot;
 *   app code uses the service (`register()` or `plainRows`).
 * - **A per-process cache store** (memory, file): one warning that other servers may show old text
 *   for up to `cacheTtl` seconds.
 * - **An override table or a side table missing from the schema** (a migration not run): one
 *   warning per table at boot naming the fix; `t()` and the bundle use the code catalogs, admin
 *   requests answer `503 translations_unavailable`, the rest of the app is unaffected.
 * - **No permission provider:** one warning; every admin request is refused.
 * - **No cache manager, or a failing cache:** overrides are read from the database.
 *
 * @module
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  type Application,
  CacheManagerToken,
  type CacheStore,
  DatabaseConnectionToken,
  FileCacheStore,
  MemoryCacheStore,
  ServiceProvider,
} from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import {
  ClockToken,
  canonicalLocale,
  defineMessages,
  LoggerToken,
  type MessageCatalog,
  type Messages,
  MessagesToken,
  PermissionProviderToken,
  ResourceCatalogToken,
  ScreenRegistryToken,
} from '@strutvane/framework/core'
import * as database from '@strutvane/framework/database'
import { OverrideCache } from './cache.ts'
import { NO_LOCALE, SourceCatalog } from './catalog.ts'
import { translationCommands } from './commands.ts'
import { ContentTranslations } from './content.ts'
import { errorName, TranslationsError } from './errors.ts'
import { createHandlers, type TranslationsHandlers } from './http/handlers.ts'
import { TRANSLATIONS_MESSAGES_EN } from './messages.ts'
import { OVERRIDES_TABLE, TENANT_OVERRIDES_TABLE } from './names.ts'
import { columnsOf } from './orm.ts'
import { type CatalogLike, catalogOf, RecordSources } from './records.ts'
import { PACKAGE_NAME, screenRegistrations } from './screens.ts'
import { TranslationService } from './service.ts'
import { CONFIG_KEY, resolveSettings, type TranslationsSettings } from './settings.ts'
import { OverrideStore } from './store.ts'
import { StringTranslations } from './strings.ts'
import { TranslationServiceToken } from './tokens.ts'

export { TranslationServiceToken } from './tokens.ts'

/**
 * The service provider (see the module docs).
 *
 * @example
 * // bootstrap/providers.ts
 * const providers: readonly AnyProvider[] = [AppServiceProvider, TranslationsServiceProvider]
 */
export class TranslationsServiceProvider extends ServiceProvider {
  #settings: TranslationsSettings | undefined
  #sources: RecordSources | undefined
  /** Tenancy as the runtime reads it, resolved at boot (before: the `tenancy` config key). */
  #tenancy: Tenancy | undefined
  /** When the app booted (epoch ms): the `updatedAt` of screen rows nobody changed. */
  #bootedAt = 0

  /** The resolved settings (after `register()`). */
  get settings(): TranslationsSettings | undefined {
    return this.#settings
  }

  override register(app: Application): void {
    const repository = app.configRepository
    const settings = resolveSettings(
      repository.has(CONFIG_KEY) ? repository.get(CONFIG_KEY) : undefined,
    )
    this.#settings = settings
    const tenancy = (): boolean => (this.#tenancy ?? tenancyFromConfig(app)).on
    const container = app.container
    const logger = () => app.make(LoggerToken).child({ module: 'translations' })
    const sources = new RecordSources({ models: () => settings.models, logger })
    this.#sources = sources
    // A singleton built on first use: the logger, cache and database are bound by then.
    container.singleton(TranslationServiceToken, () => {
      const log = logger()
      return new TranslationService(
        settings,
        new StringTranslations({
          settings,
          catalog: new SourceCatalog(() => app.make(MessagesToken), settings.fallbackLocale),
          store: new OverrideStore(),
          ...cacheOf(app, settings, log),
          tenancy,
          afterCommit: (work) =>
            container.has(DatabaseConnectionToken)
              ? app.make(DatabaseConnectionToken).afterCommit(work)
              : work(),
          logger: log,
          now: () => app.make(ClockToken).now(),
          bootedAt: () => this.#bootedAt,
        }),
        new ContentTranslations(settings, sources, { tenancy }),
      )
    })
    app.addMessages(TRANSLATIONS_MESSAGES_EN, ...negotiableLocales(settings))
    if (settings.routes) {
      let handlers: TranslationsHandlers | undefined
      const ready = (): TranslationsHandlers => {
        handlers ??= createHandlers({
          service: app.make(TranslationServiceToken),
          permissions: () =>
            container.has(PermissionProviderToken)
              ? container.make(PermissionProviderToken)
              : undefined,
          logger: logger(),
          tenancy,
          resources: () =>
            container.has(ResourceCatalogToken) ? container.make(ResourceCatalogToken) : undefined,
        })
        return handlers
      }
      app.addRoutes(
        (router) => {
          router.get('/bundle', (ctx) => ready().bundle(ctx)).name('translations.bundle')
          router.get('/strings', (ctx) => ready().strings(ctx)).name('translations.strings')
          router.get('/strings/{ref}', (ctx) => ready().string(ctx)).name('translations.string')
          router.put('/strings/{ref}', (ctx) => ready().setString(ctx)).name('translations.set')
          router
            .delete('/strings/{ref}', (ctx) => ready().forgetString(ctx))
            .name('translations.forget')
          router.get('/missing', (ctx) => ready().missing(ctx)).name('translations.missing')
          router.get('/export', (ctx) => ready().exportFile(ctx)).name('translations.export')
          router.post('/import', (ctx) => ready().importFile(ctx)).name('translations.import')
          router
            .get('/models/{table}/{id}', (ctx) => ready().record(ctx))
            .name('translations.record')
          router
            .put('/models/{table}/{id}/{locale}', (ctx) => ready().setRecord(ctx))
            .name('translations.record.set')
          router
            .delete('/models/{table}/{id}/{locale}', (ctx) => ready().forgetRecord(ctx))
            .name('translations.record.forget')
        },
        { prefix: settings.path, group: 'api' },
      )
    }
    for (const command of translationCommands({
      basePath: app.basePath,
      settings: () => settings,
      service: () => app.make(TranslationServiceToken),
      now: () => app.make(ClockToken).now(),
      run: (work) => app.run(work),
      tenancy: () => this.#tenancy ?? tenancyFromConfig(app),
    }))
      app.addCommand(command)
  }

  override async boot(app: Application): Promise<void> {
    const settings = this.#settings ?? resolveSettings(undefined)
    const logger = app.make(LoggerToken).child({ module: 'translations' })
    this.#bootedAt = app.make(ClockToken).now()
    checkMessages(app.make(MessagesToken), settings.fallbackLocale)
    const tenancy = await readTenancy(app)
    this.#tenancy = tenancy
    warnOnWildcardReach(app, settings, logger)
    const sources = this.#sources
    if (sources !== undefined) {
      sources.useCatalog(this.modelCatalog(app))
      sources.checkPlainRows()
      await sources.verifyConfiguredModels()
      if (settings.routes && !sources.usesCatalog && Object.keys(settings.models).length > 0)
        logger.warn(
          'translations: the model routes need the framework’s model catalog (0.6+); they answer 404',
          {
            hint: 'Translate records from app code (translations().setTranslations), or upgrade @strutvane/framework to 0.6.',
          },
        )
    }
    for (const table of tenancy.on ? [OVERRIDES_TABLE, TENANT_OVERRIDES_TABLE] : [OVERRIDES_TABLE])
      if (columnsOf(table) === undefined)
        logger.warn(
          'translations: an override table is not in the schema; strings come from code',
          {
            table,
            hint: 'Run node strut migrate (node strut install:translations writes its migration).',
          },
        )
    for (const model of Object.values(settings.models)) {
      if (columnsOf(model.table) === undefined)
        logger.warn('translations: a translatable table is not in the schema', {
          table: model.table,
          hint: 'Create it in a migration and run node strut migrate, or remove it from config/translations.ts.',
        })
      const side = columnsOf(model.sideTable)
      if (side === undefined)
        logger.warn('translations: a side table is not in the schema', {
          table: model.table,
          sideTable: model.sideTable,
          hint: `Run node strut translations:table ${model.table}, then node strut migrate.`,
        })
      else if (tenancy.on && ![...side.values()].some((column) => column.tenant === true))
        logger.error('translations: a side table has no tenant column in a tenancy app; refused', {
          table: model.table,
          sideTable: model.sideTable,
          hint: `Drop it in a migration and run node strut translations:table ${model.table} again, then node strut migrate.`,
        })
    }
    const container = app.container
    if (settings.routes && !container.has(PermissionProviderToken))
      logger.warn('translations: no permission provider; every admin request is refused', {
        hint: `Install @strutvane/auth (or bind PermissionProviderToken) and grant ${settings.permissions.view} / ${settings.permissions.update}.`,
      })
    if (!settings.screens || !settings.routes) return
    if (!container.has(ScreenRegistryToken)) {
      logger.info('translations: no screen registry; the admin screens are skipped', {})
      return
    }
    const registry = container.make(ScreenRegistryToken).for(PACKAGE_NAME)
    for (const registration of screenRegistrations(settings)) registry.add(registration)
  }

  /**
   * The framework's model catalog, or `undefined` (framework 0.5.8). A subclass may answer
   * another catalog (a test double, or an app's own while the framework has none).
   *
   * @example
   * class AppTranslations extends TranslationsServiceProvider {
   *   protected override modelCatalog(): CatalogLike { return myCatalog }
   * }
   */
  protected modelCatalog(app: Application): CatalogLike | undefined {
    return catalogOf(app)
  }
}

export default TranslationsServiceProvider

/** The override cache, when the cache is on and the app has a cache manager. */
function cacheOf(
  app: Application,
  settings: TranslationsSettings,
  logger: Logger,
): { readonly cache?: OverrideCache } {
  if (settings.cacheTtl === 0 || !app.container.has(CacheManagerToken)) return {}
  try {
    const store = app.make(CacheManagerToken).store(settings.cacheStore ?? undefined)
    if (perProcess(store))
      logger.warn(
        'translations: the cache store is per process; other servers may show old text for a while',
        {
          ttlSeconds: settings.cacheTtl,
          hint: 'Use a shared store (database, redis) as cacheStore in config/translations.ts, or a shorter cacheTtl.',
        },
      )
    return { cache: new OverrideCache({ store, ttl: settings.cacheTtl, logger }) }
  } catch (error) {
    logger.warn('translations: the cache store is not available; reading the database', {
      store: settings.cacheStore,
      error: errorName(error),
    })
    return {}
  }
}

/**
 * Auth's role wildcards must not reach the admin permissions (an app-wide override changes text
 * for every team). The installer adds `translations` to auth's `wildcardExclude`, but only when
 * `config/auth.ts` exists then: installed before auth, or with a list it couldn't edit, the
 * exclusion is missing. Checked on every boot from the `auth` config key (no import of auth),
 * whatever the install order was.
 */
function warnOnWildcardReach(
  app: Application,
  settings: TranslationsSettings,
  logger: Logger,
): void {
  const repository = app.configRepository
  if (!repository.has('auth')) return
  const auth: unknown = repository.get('auth')
  const list: unknown =
    typeof auth === 'object' && auth !== null
      ? (auth as { readonly wildcardExclude?: unknown }).wildcardExclude
      : undefined
  if (!Array.isArray(list)) return
  const resources = new Set(
    Object.values(settings.permissions).map((permission) => permission.split('.')[0]),
  )
  const reached = [...resources].filter((resource) => !list.includes(resource))
  if (reached.length > 0)
    logger.warn(
      'translations: auth role wildcards reach the translation permissions; any role with *.update can change app-wide text',
      {
        resources: reached,
        hint: `Add ${reached.map((r) => `'${r}'`).join(', ')} to wildcardExclude in config/auth.ts and grant the permissions by exact name.`,
      },
    )
}

/** Is the store per process (memory) or per machine (file), so other servers keep old entries? */
function perProcess(store: CacheStore): boolean {
  return store instanceof MemoryCacheStore || store instanceof FileCacheStore
}

/**
 * The framework's message fallback locale. Framework 0.5.8's resolver always falls back to English
 * (the app's `Messages` is built without a fallback option, and the package layer's chain ends in
 * `en`); a framework whose `Messages` names its own `fallbackLocale` is read by name.
 *
 * @example
 * frameworkFallbackLocale(app.make(MessagesToken)) // 'en'
 */
export function frameworkFallbackLocale(messages: Messages): string {
  const own: unknown = Reflect.get(messages, 'fallbackLocale')
  return typeof own === 'string' ? (canonicalLocale(own) ?? own) : 'en'
}

/**
 * An empty catalog for each listed locale, so the framework negotiates it (#14).
 *
 * **Why.** The framework picks the request locale from `Accept-Language` only among the locales
 * its message catalogs define (`Messages.locales()`). A language listed in `config/translations.ts`
 * whose translations live only in the database (no `lang/hi/` in the app, which is the point of
 * translating without a deploy) was therefore never the request locale: `Accept-Language: hi`
 * got English everywhere, overrides included. An empty package catalog adds the locale to that
 * list and nothing else: packages' catalogs only fill keys the app and the framework don't define,
 * and an empty one defines none, so every lookup still falls back exactly as before.
 *
 * `und` is skipped: this package reserves it (the key list is `missingKeys('und')`).
 *
 * @example
 * app.addMessages(...negotiableLocales(settings)) // locales() now includes 'hi'
 */
export function negotiableLocales(settings: TranslationsSettings): readonly MessageCatalog[] {
  return settings.locales
    .filter((locale) => locale !== NO_LOCALE)
    .map((locale) => defineMessages(locale, {}))
}

/**
 * The boot checks of the code catalogs (RFC §4.2, §9): `fallbackLocale` must be the framework's
 * (the key list and every source string come from that locale), and no catalog may define `und`
 * (the key list is `missingKeys('und')`).
 *
 * @throws TranslationsError `translations_invalid_config`, naming both values
 */
function checkMessages(messages: Messages, fallbackLocale: string): void {
  const framework = frameworkFallbackLocale(messages)
  if (framework !== fallbackLocale)
    throw new TranslationsError('translations_invalid_config', {
      message: `config/translations.ts: fallbackLocale is ${fallbackLocale}, but the framework's messages fall back to ${framework}.`,
      hint: `Set fallbackLocale: '${framework}' in config/translations.ts: the source strings are the ${framework} catalogs.`,
    })
  if (messages.locales().includes(NO_LOCALE))
    throw new TranslationsError('translations_invalid_config', {
      message: `A message catalog defines the locale ${NO_LOCALE}, which @strutvane/translations reserves.`,
      hint: `Rename lang/${NO_LOCALE} (und means "undetermined"; use a real language tag).`,
    })
}

/**
 * Whether the app uses tenancy, and its tenant column (the framework's default `tenant_id` unless
 * the app names another).
 *
 * @example
 * const tenancy: Tenancy = { on: true, column: 'tenant_id' }
 */
export interface Tenancy {
  readonly on: boolean
  readonly column: string
}

/** The framework's default tenant column (`t.tenant()` with no name). */
const DEFAULT_TENANT_COLUMN = 'tenant_id'
const COLUMN_NAME = /^[a-z][a-z0-9_]{0,62}$/

/** Tenancy from the `tenancy` config key alone (before boot resolves it like the runtime). */
function tenancyFromConfig(app: Application): Tenancy {
  const repository = app.configRepository
  return tenancyIn(repository.has('tenancy') ? repository.get('tenancy') : undefined)
}

/**
 * Does the app use tenancy, read the way the runtime reads it (RFC §3.1): the framework's own
 * `tenantColumn()` when it exports one (0.6+); else the `tenancy` config key, else the default
 * export of `config/tenancy.ts`, saying `enabled: true`.
 */
async function readTenancy(app: Application): Promise<Tenancy> {
  const reader: unknown = Reflect.get(database, 'tenantColumn')
  if (typeof reader === 'function') {
    try {
      const column: unknown = reader()
      return typeof column === 'string' && COLUMN_NAME.test(column)
        ? { on: true, column }
        : { on: false, column: DEFAULT_TENANT_COLUMN }
    } catch {
      // Not known yet (a script without configureOrm): read the config like 0.5.8 below.
    }
  }
  const repository = app.configRepository
  if (repository.has('tenancy')) return tenancyIn(repository.get('tenancy'))
  const file = join(app.basePath, 'config', 'tenancy.ts')
  if (!existsSync(file)) return { on: false, column: DEFAULT_TENANT_COLUMN }
  // Exactly the runtime's reading (framework `configureTenancy`): the module's default export.
  const loaded = (await import(pathToFileURL(file).href)) as { readonly default?: unknown }
  return tenancyIn(loaded.default)
}

/** `{ enabled: true, column? }` as the framework's `configureTenancy` reads it. */
function tenancyIn(setting: unknown): Tenancy {
  if (typeof setting !== 'object' || setting === null)
    return { on: false, column: DEFAULT_TENANT_COLUMN }
  const { enabled, column } = setting as { readonly enabled?: unknown; readonly column?: unknown }
  return {
    on: enabled === true,
    column: typeof column === 'string' && COLUMN_NAME.test(column) ? column : DEFAULT_TENANT_COLUMN,
  }
}
