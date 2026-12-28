/**
 * The JSON API (RFC §7), mounted under `path` (default `/api/_translations`) in the app's `api`
 * group (CSRF on unsafe methods, rate limiting):
 *
 * | Route | Needs |
 * |---|---|
 * | `GET /bundle?locale=` | nothing while `bundle.public` (the default), else a signed-in user |
 * | `GET /strings`, `GET /strings/{ref}`, `GET /missing`, `GET /export` | `translations.view` |
 * | `PUT /strings/{ref}`, `DELETE /strings/{ref}`, `POST /import` | `translations.update` |
 * | `GET /models/{table}/{id}` | `view` on the record under its model's policy (else 404) |
 * | `PUT`, `DELETE /models/{table}/{id}/{locale}` | record `view` (404) and `update` (403) |
 *
 * `{ref}` is `<locale>~<key>`. **Deny by default:** no permission provider, a failing, slow or
 * unclear answer refuses. **No enumeration:** an unlisted table, a malformed key, a missing,
 * trashed or foreign record and a record the caller may not view all answer the same `404`.
 *
 * **Scope comes from the request, never the body** (`src/access.ts`): a tenant request reads and
 * writes that tenant's overrides; a platform request the app's; a tenant-bound actor without a
 * tenant is refused.
 *
 * Errors the framework raises about the request itself (415, 413, malformed JSON) are left to its
 * own problem rendering; anything unexpected is logged by name only (a database error can quote
 * data) and answered `503 translations_unavailable`.
 *
 * @module
 */
import type { HttpContext, PolicyRegistry } from '@strutvane/framework'
import type { Actor, Logger, Permission } from '@strutvane/framework/contracts'
import { negotiateLocale } from '@strutvane/framework/core'
import { type AccessOptions, allowed, scopeOf } from '../access.ts'
import { errorName, isTenantRequired, isTranslationsError, TranslationsError } from '../errors.ts'
import { parseRef, TABLE_NAME } from '../names.ts'
import type { Row } from '../orm.ts'
import { mayRecord } from '../policy.ts'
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
 * createHandlers({ service, policies, permissions, logger, tenancy: false })
 */
export interface HandlerOptions extends AccessOptions {
  readonly service: TranslationService
  /** The app's policy registry, resolved per request. */
  readonly policies: () => PolicyRegistry
  readonly logger: Logger
  readonly tenancy: boolean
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
      if (isRequestError(error)) throw error
      options.logger.warn('translations: a request failed', { error: errorName(error) })
      return problem('translations_unavailable')
    }
  }

  /** Signed in, in a scope, and allowed `permission`; otherwise the matching problem. */
  const admin = (
    ctx: HttpContext,
    permission: 'view' | 'update',
    locale: () => string | undefined | Promise<string | undefined>,
    work: (actor: Actor, scope: ScopeName) => Promise<Response>,
  ): Promise<Response> =>
    guard(async () => {
      const actor: Actor | null = ctx.user
      if (actor === null) return problem('translations_unauthenticated')
      const scope = scopeOf(actor, { tenancy: options.tenancy })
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

  const warned = new Set<string>()
  /** Say once per table why its model routes answer 404 (the app never registered its class). */
  const unregistered = (table: string): void => {
    if (warned.has(table)) return
    warned.add(table)
    options.logger.warn(
      'translations: model routes need the app’s class; call translations().register(<Model>) in a provider’s boot()',
      { table },
    )
  }

  /** The record in the URL, if the caller may view it; otherwise the same 404 for every reason. */
  const visibleRecord = async (
    ctx: HttpContext,
    actor: Actor,
  ): Promise<{ readonly row: Row; readonly config: TranslatableSettings }> => {
    const table = ctx.param('table')
    if (!TABLE_NAME.test(table) || !Object.hasOwn(settings.models, table))
      throw new TranslationsError('translations_not_found')
    if (!service.content.isRegistered(table)) {
      unregistered(table)
      throw new TranslationsError('translations_not_found')
    }
    const config = service.content.config(table)
    const row = await service.content.find(table, ctx.param('id'))
    if (
      row === undefined ||
      !(await mayRecord(options.policies(), config.model, 'view', actor, row))
    )
      throw new TranslationsError('translations_not_found')
    return { row, config }
  }

  /** Signed in, in a scope, the record visible and (for changes) updatable. */
  const recordRoute = (
    ctx: HttpContext,
    ability: 'view' | 'update',
    work: (row: Row, config: TranslatableSettings) => Promise<Response>,
  ): Promise<Response> =>
    guard(async () => {
      const actor: Actor | null = ctx.user
      if (actor === null) return problem('translations_unauthenticated')
      if (scopeOf(actor, { tenancy: options.tenancy }) !== 'tenant' && options.tenancy)
        return problem('translations_tenant_required')
      const { row, config } = await visibleRecord(ctx, actor)
      if (
        ability === 'update' &&
        !(await mayRecord(options.policies(), config.model, 'update', actor, row))
      )
        return problem('translations_forbidden')
      return work(row, config)
    })

  const recordView = async (row: Row, config: TranslatableSettings): Promise<unknown> => {
    const source: Record<string, unknown> = {}
    for (const field of config.fields) source[field] = row[field] ?? null
    return {
      table: config.table,
      id: row['id'],
      sourceLocale: settings.fallbackLocale,
      locales: settings.locales.filter((locale) => locale !== settings.fallbackLocale),
      fields: config.fields,
      source,
      translations: await service.content.translationsOf(row),
    }
  }

  return {
    bundle: (ctx) =>
      guard(async () => {
        const asked = parseBundleQuery(ctx.query)
        if (!settings.bundle.public && ctx.user === null)
          return problem('translations_unauthenticated')
        const locale =
          asked ??
          negotiateLocale(
            ctx.request.headers.get('accept-language') ?? undefined,
            settings.locales,
            settings.fallbackLocale,
          )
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
        async (_actor, scope) => {
          parseNoQuery(ctx.query)
          const { locale, key } = refIn(ctx)
          if (!strings.catalog.has(key)) throw new TranslationsError('translations_not_found')
          await strings.forget(locale, key, { scope })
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
            updatedAt: null,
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
      recordRoute(ctx, 'view', async (row, config) => {
        parseNoQuery(ctx.query)
        return json(200, { data: await recordView(row, config) })
      }),

    setRecord: (ctx) =>
      recordRoute(ctx, 'update', async (row, config) => {
        parseNoQuery(ctx.query)
        const fields = parseFieldsBody(await ctx.body())
        await service.content.setTranslations(row, ctx.param('locale'), fields)
        return json(200, { data: await recordView(row, config) })
      }),

    forgetRecord: (ctx) =>
      recordRoute(ctx, 'update', async (row) => {
        parseNoQuery(ctx.query)
        await service.content.forgetTranslations(row, ctx.param('locale'))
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

/** A 4xx the framework raised about the request itself (415, 413, malformed JSON). */
function isRequestError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const status = (error as { readonly status?: unknown }).status
  return typeof status === 'number' && status >= 400 && status < 500
}
