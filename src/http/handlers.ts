/**
 * The JSON API (RFC §7), mounted under `path` (default `/api/_translations`) in the app's `api`
 * group (CSRF on unsafe methods, rate limiting):
 *
 * | Route | Needs |
 * |---|---|
 * | `GET /bundle?locale=` | nothing while `bundle.public` (the default), else a signed-in user |
 * | `GET /strings`, `GET /strings/{ref}`, `GET /missing`, `GET /export` | `translations.view` |
 * | `PUT /strings/{ref}`, `DELETE /strings/{ref}`, `POST /import` | `translations.update` |
 * | `GET /models/{table}/{id}` | `view` on the record under the catalog's policy (else 404) |
 * | `PUT`, `DELETE /models/{table}/{id}/{locale}` | record `view` (404) and `update` (403) |
 *
 * **Model routes are served only with the framework's model catalog** (`ModelCatalogToken`,
 * framework 0.6+): the record is loaded with the catalog's class and authorized with the catalog's
 * policy only, so a table the API serves to admins only is never authorized under the class's own
 * policy. On framework 0.5.8 every model route answers `404` (the provider warns once at boot);
 * app code uses the service. **Field read rules:** when the permission provider implements
 * `filterableFields(actor, table)`, model routes serve and accept only those of the listed
 * fields (others are left out of reads and refused as `unknown_field` on writes); a throwing or
 * slow answer allows no field.
 *
 * `{ref}` is `<locale>~<key>`. **Deny by default:** no permission provider, a failing, slow or
 * unclear answer refuses. **No enumeration:** an unlisted table, a malformed key, a missing,
 * trashed or foreign record and a record the caller may not view all answer the same `404`.
 *
 * **Scope comes from the request, never the body** (`src/access.ts`): a tenant request reads and
 * writes that tenant's overrides; a platform request the app's; a tenant-bound actor without a
 * tenant is refused.
 *
 * **A request with a tenant while tenancy reads as off is refused** with `503
 * translations_unavailable` (logged), never served as the app scope.
 *
 * Errors the framework raises about the request itself (415, 413, malformed JSON) are left to its
 * own problem rendering. A database or driver failure (a missing table included) is logged by name
 * only (a database message can quote data) and answered `503 translations_unavailable`; any other
 * error is the framework's own `500 internal_error`, so a bug never passes for an outage.
 *
 * @module
 */
import type { HttpContext } from '@strutvane/framework'
import type { Actor, Logger, Permission } from '@strutvane/framework/contracts'
import { negotiateLocale } from '@strutvane/framework/core'
import { currentTenant } from '@strutvane/framework/database'
import { type AccessOptions, allowed, readableFields, scopeOf } from '../access.ts'
import {
  errorName,
  isDatabaseFailure,
  isTenantRequired,
  isTranslationsError,
  TranslationsError,
} from '../errors.ts'
import { parseRef, RECORD_KEY, TABLE_NAME } from '../names.ts'
import type { Row } from '../orm.ts'
import type { RecordSource } from '../records.ts'
import type { TranslationService } from '../service.ts'
import { isPlainObject, type TranslatableSettings } from '../settings.ts'
import type { ScopeName } from '../strings.ts'
import { canonicalOrUndefined } from '../validate.ts'
import { parseFieldsBody, parseImportBody, parseValueBody } from './body.ts'
import {
  parseBundleQuery,
  parseExportQuery,
  parseMissingQuery,
  parseNoQuery,
  parseStringsQuery,
} from './query.ts'
import { bundleResponse, json, problem, problemFrom } from './respond.ts'

/**
 * What the handlers need.
 *
 * @example
 * createHandlers({ service, permissions, logger, tenancy: () => false })
 */
export interface HandlerOptions extends AccessOptions {
  readonly service: TranslationService
  readonly logger: Logger
  /** Does the app use tenancy? Read per request: the provider resolves it at boot. */
  readonly tenancy: () => boolean
}

/**
 * The route handlers.
 *
 * @example
 * router.get('/bundle', (ctx) => handlers.bundle(ctx))
 */
export interface TranslationsHandlers {
  bundle(ctx: HttpContext): Promise<Response>
  strings(ctx: HttpContext): Promise<Response>
  string(ctx: HttpContext): Promise<Response>
  setString(ctx: HttpContext): Promise<Response>
  forgetString(ctx: HttpContext): Promise<Response>
  missing(ctx: HttpContext): Promise<Response>
  exportFile(ctx: HttpContext): Promise<Response>
  importFile(ctx: HttpContext): Promise<Response>
  record(ctx: HttpContext): Promise<Response>
  setRecord(ctx: HttpContext): Promise<Response>
  forgetRecord(ctx: HttpContext): Promise<Response>
}

/**
 * Build the handlers (see the module docs).
 *
 * @example
 * const handlers = createHandlers(options)
 */
export function createHandlers(options: HandlerOptions): TranslationsHandlers {
  const { service } = options
  const { settings } = service
  const strings = service.strings

  const guard = async (work: () => Promise<Response>): Promise<Response> => {
    try {
      return await work()
    } catch (error) {
      if (isTranslationsError(error)) return problemFrom(error)
      if (isTenantRequired(error)) return problem('translations_tenant_required')
      if (!isDatabaseFailure(error)) throw error
      options.logger.warn('translations: the database failed a request', {
        error: errorName(error),
      })
      return problem('translations_unavailable')
    }
  }

  /**
   * A request whose tenant the package can't honour: refused and logged, never served as the app
   * scope (the tenant's admin would change text for every team). Two cases:
   * - the request has a tenant while tenancy reads as off;
   * - tenancy is on and the request has a tenant, but the database layer is not in that tenant
   *   (`currentTenant()` missing or another one): the framework and this package disagree about
   *   tenancy, and the scope rules below would otherwise read the request as a platform one.
   */
  let warnedAt = Number.NEGATIVE_INFINITY
  const tenantWithoutTenancy = (ctx: HttpContext): Response | undefined => {
    const requested = ctx.tenant?.id
    if (requested === undefined) return undefined
    if (options.tenancy()) {
      const active = currentTenant()
      if (active !== undefined && active.toLowerCase() === String(requested).toLowerCase())
        return undefined
    }
    // At most one line a minute: the public bundle route would otherwise let anyone flood the log.
    const now = performance.now()
    if (now - warnedAt >= 60_000) {
      warnedAt = now
      options.logger.warn(
        options.tenancy()
          ? 'translations: a request has a tenant the database layer is not in; refused'
          : 'translations: a request has a tenant but tenancy reads as off; refused',
        {
          hint: options.tenancy()
            ? 'Check that config/tenancy.ts and the framework agree that tenancy is on (enabled: true, the tenant column).'
            : 'Turn tenancy on in config/tenancy.ts (enabled: true), or stop resolving a tenant.',
        },
      )
    }
    return problem('translations_unavailable')
  }

  /** Signed in, in a scope, and allowed `permission`; otherwise the matching problem. */
  const admin = (
    ctx: HttpContext,
    permission: 'view' | 'update',
    locale: () => string | undefined | Promise<string | undefined>,
    work: (actor: Actor, scope: ScopeName) => Promise<Response>,
  ): Promise<Response> =>
    guard(async () => {
      const refused = tenantWithoutTenancy(ctx)
      if (refused !== undefined) return refused
      const actor: Actor | null = ctx.user
      if (actor === null) return problem('translations_unauthenticated')
      const scope = scopeOf(actor, { tenancy: options.tenancy() })
      const name: Permission = settings.permissions[permission]
      const context = { locale: canonicalOrUndefined(await locale()) ?? null, scope }
      if (!(await allowed(options, actor, name, context))) return problem('translations_forbidden')
      return work(actor, scope)
    })

  /** The `(locale, key)` in the URL, or the same 404 for every malformed ref. */
  const refIn = (ctx: HttpContext): { readonly locale: string; readonly key: string } => {
    const ref = parseRef(ctx.param('ref'))
    if (ref === undefined) throw new TranslationsError('translations_not_found')
    return ref
  }
  const refLocale = (ctx: HttpContext): string | undefined => parseRef(ctx.param('ref'))?.locale

  /** The record in the URL, if the caller may view it; otherwise the same 404 for every reason. */
  const visibleRecord = async (
    ctx: HttpContext,
    actor: Actor,
  ): Promise<{
    readonly row: Row
    readonly config: TranslatableSettings
    readonly source: RecordSource
  }> => {
    const table = ctx.param('table')
    const key = ctx.param('id')
    // Served only with the framework's model catalog (0.6+); the provider warned at boot.
    if (
      !service.content.sources.usesCatalog ||
      !TABLE_NAME.test(table) ||
      !Object.hasOwn(settings.models, table) ||
      !RECORD_KEY.test(key)
    )
      throw new TranslationsError('translations_not_found')
    const config = service.content.config(table)
    const source = await sourceOrNothing(table)
    const may = source?.may
    if (source === undefined || may === undefined)
      throw new TranslationsError('translations_not_found')
    const row = await findOrNothing(source, key)
    if (row === undefined || !(await may('view', actor, row)))
      throw new TranslationsError('translations_not_found')
    return { row, config, source }
  }

  /**
   * The table's source, or `undefined` for a configuration error too: that was logged (with the
   * table and the fix), and its text names columns and classes, so a caller only sees the 404.
   */
  const sourceOrNothing = async (table: string): Promise<RecordSource | undefined> => {
    try {
      return await service.content.sources.source(table)
    } catch (error) {
      if (isTranslationsError(error) && error.code === 'translations_invalid_config') {
        options.logger.error('translations: a translatable table is misconfigured; refused', {
          table,
          detail: error.message,
        })
        return undefined
      }
      // A database failure stays a 503 (RFC §7.3). Any other failure of the lookup (the catalog
      // not ready, an ambiguous model, a bug): the same 404 as an unlisted table, so a 500 never
      // tells a caller which tables are configured.
      if (isDatabaseFailure(error)) throw error
      options.logger.error('translations: the model catalog failed for a translatable table', {
        table,
        error: errorName(error),
      })
      return undefined
    }
  }

  /**
   * The record, or `undefined` when the key can't be one: a key of the wrong shape for the
   * primary key (a uuid on an integer key) is a 404 like any missing record, never the framework's
   * 422, which would tell which tables are served.
   */
  const findOrNothing = async (source: RecordSource, key: string): Promise<Row | undefined> => {
    try {
      return await source.model.query().find(/^[0-9]+$/.test(key) ? Number(key) : key)
    } catch (error) {
      if (errorName(error) === 'CastError') return undefined
      throw error
    }
  }

  /** Signed in, in a scope, the record visible and (for changes) updatable. */
  const recordRoute = (
    ctx: HttpContext,
    ability: 'view' | 'update',
    work: (
      row: Row,
      config: TranslatableSettings,
      fields: ReadonlySet<string>,
    ) => Promise<Response>,
  ): Promise<Response> =>
    guard(async () => {
      const refused = tenantWithoutTenancy(ctx)
      if (refused !== undefined) return refused
      const actor: Actor | null = ctx.user
      if (actor === null) return problem('translations_unauthenticated')
      const tenancy = options.tenancy()
      if (scopeOf(actor, { tenancy }) !== 'tenant' && tenancy)
        return problem('translations_tenant_required')
      const { row, config, source } = await visibleRecord(ctx, actor)
      if (ability === 'update' && !(await source.may?.('update', actor, row)))
        return problem('translations_forbidden')
      // Both read rules: the provider's field rules and the policy's (as the CRUD API applies).
      const ruled = await readableFields(options, actor, config.table, config.fields)
      const policy =
        source.readable === undefined ? new Set<string>() : await source.readable(actor)
      const fields = new Set(
        [...ruled].filter((field) => policy === undefined || policy.has(field)),
      )
      return work(row, config, fields)
    })

  const recordView = async (
    row: Row,
    config: TranslatableSettings,
    readable: ReadonlySet<string>,
  ): Promise<unknown> => {
    const fields = config.fields.filter((field) => readable.has(field))
    // The model's own serialisation (hidden columns left out), as the CRUD API serves it.
    const toJSON = (row as { readonly toJSON?: unknown }).toJSON
    const served: Readonly<Record<string, unknown>> =
      typeof toJSON === 'function' ? (toJSON.call(row) as Readonly<Record<string, unknown>>) : row
    const source: Record<string, unknown> = {}
    for (const field of fields) source[field] = served[field] ?? null
    const translations: Record<string, Record<string, string>> = {}
    for (const [locale, values] of Object.entries(await service.content.translationsOf(row))) {
      const kept: Record<string, string> = {}
      for (const field of fields) {
        const value = values[field]
        if (value !== undefined) kept[field] = value
      }
      if (Object.keys(kept).length > 0) translations[locale] = kept
    }
    return {
      table: config.table,
      id: row['id'],
      sourceLocale: settings.fallbackLocale,
      locales: settings.locales.filter((locale) => locale !== settings.fallbackLocale),
      fields,
      source,
      translations,
    }
  }

  /**
   * The bundle's locale when the query names none: the framework's negotiated request locale when
   * it is enabled here, else this package's `Accept-Language` match against `locales`. The
   * framework negotiates against its catalogs' locales (gap 2); the provider adds every listed
   * locale to them (#14), so the second branch only runs when the framework picked a code
   * catalog's locale this list doesn't enable (`pt` while `pt-BR` is listed).
   */
  const bundleLocale = (ctx: HttpContext): string => {
    const negotiated = canonicalOrUndefined(ctx.state.locale)
    if (negotiated !== undefined && settings.locales.includes(negotiated)) return negotiated
    return negotiateLocale(
      ctx.request.headers.get('accept-language') ?? undefined,
      settings.locales,
      settings.fallbackLocale,
    )
  }

  return {
    bundle: (ctx) =>
      guard(async () => {
        const refused = tenantWithoutTenancy(ctx)
        if (refused !== undefined) return refused
        const asked = parseBundleQuery(ctx.query)
        if (!settings.bundle.public && ctx.user === null)
          return problem('translations_unauthenticated')
        const locale = asked ?? bundleLocale(ctx)
        const bundle = await strings.bundle(locale)
        return bundleResponse(bundle, ctx.request.headers.get('if-none-match'))
      }),

    strings: (ctx) => {
      const query = parseQuerySafely(() => parseStringsQuery(ctx.query))
      return admin(
        ctx,
        'view',
        () => query.value?.locale ?? settings.fallbackLocale,
        async () => {
          const parsed = query.unwrap()
          const page = await strings.list({
            locale: parsed.locale ?? settings.fallbackLocale,
            ...(parsed.q === undefined ? {} : { q: parsed.q }),
            ...(parsed.overridden === undefined ? {} : { overridden: parsed.overridden }),
            ...(parsed.cursor === undefined ? {} : { cursor: parsed.cursor }),
            limit: parsed.limit,
          })
          return json(200, {
            data: page.data,
            meta: { limit: page.limit, next_cursor: page.nextCursor },
          })
        },
      )
    },

    string: (ctx) =>
      admin(
        ctx,
        'view',
        () => refLocale(ctx),
        async () => {
          parseNoQuery(ctx.query)
          const { locale, key } = refIn(ctx)
          return json(200, { data: await strings.detail(locale, key) })
        },
      ),

    setString: (ctx) =>
      admin(
        ctx,
        'update',
        () => refLocale(ctx),
        async (actor, scope) => {
          parseNoQuery(ctx.query)
          const { locale, key } = refIn(ctx)
          if (!strings.catalog.has(key)) throw new TranslationsError('translations_not_found')
          const value = parseValueBody(await ctx.body())
          await strings.set(locale, key, value, { scope, by: actor.id })
          return json(200, { data: await strings.detail(locale, key) })
        },
      ),

    forgetString: (ctx) =>
      admin(
        ctx,
        'update',
        () => refLocale(ctx),
        async (actor, scope) => {
          parseNoQuery(ctx.query)
          const { locale, key } = refIn(ctx)
          if (!strings.catalog.has(key)) throw new TranslationsError('translations_not_found')
          await strings.forget(locale, key, { scope, by: actor.id })
          return json(204, null)
        },
      ),

    missing: (ctx) => {
      const query = parseQuerySafely(() => parseMissingQuery(ctx.query))
      return admin(
        ctx,
        'view',
        () => query.value?.locale ?? settings.fallbackLocale,
        async () => {
          const parsed = query.unwrap()
          const locale = parsed.locale ?? settings.fallbackLocale
          const keys = (await strings.missing(locale)).filter(
            (key) => parsed.cursor === undefined || key > parsed.cursor,
          )
          const canonical = canonicalOrUndefined(locale) ?? locale
          const data = keys.slice(0, parsed.limit).map((key) => ({
            ref: `${canonical}~${key}`,
            key,
            locale: canonical,
            source: strings.catalog.source(key) ?? '',
            updatedAt: strings.bootTime(),
          }))
          const next = keys.length > parsed.limit ? (data.at(-1)?.key ?? null) : null
          return json(200, {
            data,
            meta: { limit: parsed.limit, next_cursor: next, total: keys.length },
          })
        },
      )
    },

    exportFile: (ctx) => {
      const query = parseQuerySafely(() => parseExportQuery(ctx.query))
      return admin(
        ctx,
        'view',
        () => query.value?.locale,
        async (_actor, scope) => {
          const parsed = query.unwrap()
          return json(
            200,
            await strings.export(parsed.locale, { scope, effective: parsed.effective }),
          )
        },
      )
    },

    importFile: (ctx) => {
      let read: { readonly body: unknown } | { readonly error: unknown } = { body: undefined }
      return admin(
        ctx,
        'update',
        // The permission check names the locale being imported (a provider may grant rights per
        // locale). A body that can't be read, or is invalid, is reported only after the check.
        async () => {
          try {
            read = { body: await ctx.body() }
          } catch (error) {
            read = { error }
            return undefined
          }
          const locale = isPlainObject(read.body) ? read.body['locale'] : undefined
          return typeof locale === 'string' ? locale : undefined
        },
        async (actor, scope) => {
          if ('error' in read) throw read.error
          parseNoQuery(ctx.query)
          const body = parseImportBody(read.body)
          const result = await strings.import(
            { locale: body.locale, messages: body.messages },
            { scope, mode: body.mode, dryRun: body.dryRun, by: actor.id },
          )
          return json(200, { data: result })
        },
      )
    },

    record: (ctx) =>
      recordRoute(ctx, 'view', async (row, config, readable) => {
        parseNoQuery(ctx.query)
        return json(200, { data: await recordView(row, config, readable) })
      }),

    setRecord: (ctx) =>
      recordRoute(ctx, 'update', async (row, config, readable) => {
        parseNoQuery(ctx.query)
        const fields = parseFieldsBody(await ctx.body())
        await service.content.setTranslations(row, ctx.param('locale'), fields, {
          only: readable,
        })
        return json(200, { data: await recordView(row, config, readable) })
      }),

    forgetRecord: (ctx) =>
      recordRoute(ctx, 'update', async (row, _config, readable) => {
        parseNoQuery(ctx.query)
        await service.content.forgetTranslations(row, ctx.param('locale'), { only: readable })
        return json(204, null)
      }),
  }
}

/**
 * A query parsed before the permission check (so the check's context can name the locale) whose
 * error is only raised after it: a caller without the permission learns nothing from a 400.
 */
function parseQuerySafely<T>(parse: () => T): { readonly value: T | undefined; unwrap(): T } {
  try {
    const value = parse()
    return { value, unwrap: () => value }
  } catch (error) {
    return {
      value: undefined,
      unwrap: () => {
        throw error
      },
    }
  }
}
