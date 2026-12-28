/**
 * `@strutvane/translations/provider`: wires translations into an app. The installer lists
 * {@link TranslationsServiceProvider} in `bootstrap/providers.ts`.
 *
 * It connects to the app only through the framework's public seams (integration map):
 *
 * - **Container tokens:** its own `TranslationServiceToken` (what `translations()` returns);
 *   `MessagesToken`, `PermissionProviderToken`, `PolicyRegistryToken`, `ScreenRegistryToken`,
 *   `CacheManagerToken`, `DatabaseConnectionToken`, `LoggerToken`, `ClockToken` from the framework.
 * - **Messages:** its screen labels and problem texts (`app.addMessages`).
 * - **HTTP:** the JSON API (`app.addRoutes`, `api` group) and two screens.
 * - **Console:** `translations:table`, `:import`, `:export`, `:missing`.
 *
 * Failure scenarios:
 * - **Invalid `config/translations.ts`:** the boot fails naming the setting.
 * - **An override table or a side table missing from the schema** (a migration not run): one
 *   warning per table at boot naming the fix; `t()` and the bundle use the code catalogs, admin
 *   requests answer `503 translations_unavailable`, the rest of the app is unaffected.
 * - **No permission provider:** one warning; every admin request is refused.
 * - **No cache manager, or a failing cache:** overrides are read from the database.
 *
 * @module
 */
import {
  type Application,
  CacheManagerToken,
  DatabaseConnectionToken,
  PolicyRegistryToken,
  ServiceProvider,
} from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import {
  ClockToken,
  LoggerToken,
  MessagesToken,
  PermissionProviderToken,
  ScreenRegistryToken,
} from '@strutvane/framework/core'
import { OverrideCache } from './cache.ts'
import { SourceCatalog } from './catalog.ts'
import { translationCommands } from './commands.ts'
import { ContentTranslations } from './content.ts'
import { errorName } from './errors.ts'
import { createHandlers, type TranslationsHandlers } from './http/handlers.ts'
import { TRANSLATIONS_MESSAGES_EN } from './messages.ts'
import { OVERRIDES_TABLE, TENANT_OVERRIDES_TABLE } from './names.ts'
import { columnsOf } from './orm.ts'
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
    const tenancy = tenancyOn(app)
    const container = app.container
    const logger = () => app.make(LoggerToken).child({ module: 'translations' })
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
        }),
        new ContentTranslations(settings),
      )
    })
    app.addMessages(TRANSLATIONS_MESSAGES_EN)
    if (settings.routes) {
      let handlers: TranslationsHandlers | undefined
      const ready = (): TranslationsHandlers => {
        handlers ??= createHandlers({
          service: app.make(TranslationServiceToken),
          policies: () => app.make(PolicyRegistryToken),
          permissions: () =>
            container.has(PermissionProviderToken)
              ? container.make(PermissionProviderToken)
              : undefined,
          logger: logger(),
          tenancy,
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
    }))
      app.addCommand(command)
  }

  override boot(app: Application): void {
    const settings = this.#settings ?? resolveSettings(undefined)
    const logger = app.make(LoggerToken).child({ module: 'translations' })
    const tenancy = tenancyOn(app)
    for (const table of tenancy ? [OVERRIDES_TABLE, TENANT_OVERRIDES_TABLE] : [OVERRIDES_TABLE])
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
      if (columnsOf(model.sideTable) === undefined)
        logger.warn('translations: a side table is not in the schema', {
          table: model.table,
          sideTable: model.sideTable,
          hint: `Run node strut translations:table ${model.table}, then node strut migrate.`,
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
    return { cache: new OverrideCache({ store, ttl: settings.cacheTtl, logger }) }
  } catch (error) {
    logger.warn('translations: the cache store is not available; reading the database', {
      store: settings.cacheStore,
      error: errorName(error),
    })
    return {}
  }
}

/** Does the app use tenancy (`config/tenancy.ts` saying `enabled: true`)? */
function tenancyOn(app: Application): boolean {
  const repository = app.configRepository
  const tenancy: unknown = repository.has('tenancy') ? repository.get('tenancy') : undefined
  return (
    typeof tenancy === 'object' &&
    tenancy !== null &&
    (tenancy as { readonly enabled?: unknown }).enabled === true
  )
}
