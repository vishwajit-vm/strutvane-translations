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
import type { Actor, Permission, PermissionProvider } from '@strutvane/framework/contracts'
import { currentTenant } from '@strutvane/framework/database'
import { errorName, TranslationsError } from './errors.ts'
import type { ScopeName } from './strings.ts'

/** The budget of one permission check: slower is a refusal. */
export const PERMISSION_TIMEOUT_MS = 2_000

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
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const decision: unknown = await Promise.race([
      Promise.resolve().then(() => provider.can(actor, permission, undefined, context)),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), PERMISSION_TIMEOUT_MS)
        timer.unref?.()
      }),
    ])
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
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
