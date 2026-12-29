/**
 * Who may read and change string overrides through the HTTP API, and in which scope (RFC §7.1).
 *
 * **Deny by default.** Every admin route asks the app's `PermissionProvider` (`translations.view`
 * to read, `translations.update` to change; names configurable) with the context
 * `{ locale, scope }`. No provider bound, a provider that throws, takes longer than
 * {@link PERMISSION_TIMEOUT_MS} or answers anything but `{ allowed: true }`: refused.
 *
 * **The scope comes from the request, never the body:**
 *
 * | Request | Scope |
 * |---|---|
 * | tenancy on, the request has a tenant | that tenant's overrides (reads also show the app's) |
 * | no request tenant, actor not bound to a tenant (or tenancy off) | the app's overrides |
 * | a tenant-bound actor without a request tenant | nothing: `403 translations_tenant_required` |
 *
 * So a team can never write an app-wide override, nor name another team.
 *
 * @module
 */
import type {
  Actor,
  Permission,
  PermissionProvider,
  ResourceCatalog,
} from '@strutvane/framework/contracts'
import { currentTenant } from '@strutvane/framework/database'
import { errorName, TranslationsError } from './errors.ts'
import { resourceTypeOf } from './names.ts'
import type { ScopeName } from './strings.ts'
import { CHECK_TIMEOUT_MS, withTimeout } from './timeout.ts'

/** The budget of one permission check: slower is a refusal. */
export const PERMISSION_TIMEOUT_MS: number = CHECK_TIMEOUT_MS

/**
 * The scope a request works in (see the module docs).
 *
 * @throws TranslationsError `translations_tenant_required`, `translations_forbidden`
 * @example
 * scopeOf(actor, { tenancy: true }) // 'tenant'
 */
export function scopeOf(actor: Actor, options: { readonly tenancy: boolean }): ScopeName {
  const bound = typeof actor.tenantId === 'string' && actor.tenantId !== ''
  const tenant = options.tenancy ? currentTenant() : undefined
  if (tenant !== undefined) {
    // Defence in depth: the app's request hook sets the tenant; an actor stamped with another
    // tenant is refused rather than trusted.
    if (bound && actor.tenantId?.toLowerCase() !== tenant.toLowerCase())
      throw new TranslationsError('translations_forbidden')
    return 'tenant'
  }
  if (bound) throw new TranslationsError('translations_tenant_required')
  return 'app'
}

/** What {@link allowed} needs. */
export interface AccessOptions {
  /** The app's permission provider, or `undefined` when none is bound (every check fails). */
  readonly permissions: () => PermissionProvider | undefined
  readonly logger: { warn(message: string, fields?: Readonly<Record<string, unknown>>): void }
  /**
   * The framework's resource catalog (`ResourceCatalogToken`), when bound: it confirms the
   * resource name field rules are asked for.
   */
  readonly resources?: () => ResourceCatalog | undefined
}

/**
 * Does the app explicitly allow `actor` this permission? `false` for no provider, a throw, a
 * timeout or anything but `{ allowed: true }`.
 *
 * @example
 * if (!(await allowed(options, actor, 'translations.update', { locale: 'fr', scope: 'app' }))) return problem('translations_forbidden')
 */
export async function allowed(
  options: AccessOptions,
  actor: Actor,
  permission: Permission,
  context: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  const provider = options.permissions()
  if (provider === undefined) return false
  try {
    const decision: unknown = await withTimeout(
      () => provider.can(actor, permission, undefined, context),
      PERMISSION_TIMEOUT_MS,
    )
    return (
      typeof decision === 'object' &&
      decision !== null &&
      (decision as { readonly allowed?: unknown }).allowed === true
    )
  } catch (error) {
    options.logger.warn('translations: a permission check failed; refused', {
      permission,
      error: errorName(error),
    })
    return false
  }
}

/**
 * The listed fields of `table` that `actor` may read through the model routes: the intersection
 * with `PermissionProvider.filterableFields(actor, type)` when the provider implements it (the
 * framework's rule for the readable fields of a resource), else every listed field.
 *
 * `type` is the resource name the framework's CRUD API passes for the same table (`post` for
 * `posts`, {@link resourceTypeOf}), so the app's field rules for a resource govern its
 * translations too; asking with the table name would match no rule (or a provider's default).
 *
 * Fail closed, serving no field: a provider that throws, takes longer than
 * {@link PERMISSION_TIMEOUT_MS} or answers anything but a set; and a resource catalog that does
 * not describe `type` as this table (an ambiguous name such as `people` / `persons`, or a drift
 * between this package's inflector and the framework's). No provider bound: every listed field
 * (the record's policy already decided who sees the record).
 *
 * @example
 * await readableFields(options, actor, 'posts', ['title', 'body']) // Set { 'title' }
 */
export async function readableFields(
  options: AccessOptions,
  actor: Actor,
  table: string,
  fields: readonly string[],
): Promise<ReadonlySet<string>> {
  const provider = options.permissions()
  const listed = provider?.filterableFields
  if (provider === undefined || typeof listed !== 'function') return new Set(fields)
  const type = resourceTypeOf(table)
  try {
    const catalog = options.resources?.()
    if (catalog !== undefined && catalog.describe(type)?.table !== table)
      throw new TypeError('the resource catalog does not describe this table under its name')
    const answer: unknown = await withTimeout(
      () => listed.call(provider, actor, type),
      PERMISSION_TIMEOUT_MS,
    )
    if (!(answer instanceof Set)) throw new TypeError('filterableFields answered no set')
    return new Set(fields.filter((field) => answer.has(field)))
  } catch (error) {
    options.logger.warn('translations: a field-rules check failed; no field is served', {
      table,
      resource: type,
      error: errorName(error),
    })
    return new Set()
  }
}
