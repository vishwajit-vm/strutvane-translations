/**
 * The override cache (RFC §4.3): the override dictionary of one (scope, tenant, locale), in the
 * app's framework cache store.
 *
 * - **Keys can't collide across tenants:** a tenant's entries use the store's tenant view when it
 *   has one (`forTenant`), and every key carries a SHA-256 of scope, tenant and locale, so no
 *   tenant id can name another tenant's entry.
 * - **App entries are always app-wide:** the framework's repository scopes keys to the request's
 *   tenant by default (`'auto'`), so the app scope uses its `global()` view; otherwise a tenant
 *   request would keep its own copy of the app dictionary that an app-wide write never clears.
 * - **A failing cache is bypassed**, logged by error name only: overrides are then read from the
 *   database, never guessed.
 * - **Invalidation** is the service's job: it forgets the entry after the write commits.
 * - **Entries are re-checked on read:** anything that isn't a string-to-string dictionary (a
 *   corrupted or foreign entry) counts as a miss.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import { type CacheStore, isTenantScopableStore } from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import { errorName } from './errors.ts'

/** Whose overrides: the app's, or one tenant's. */
export type OverrideScope =
  | { readonly kind: 'app' }
  | { readonly kind: 'tenant'; readonly tenant: string }

/** A dictionary of key → template, with no prototype (keys come from outside). */
export type Dictionary = Readonly<Record<string, string>>

/** Key → last update (ISO 8601, or `null` when unknown), for the admin list. */
export type UpdateTimes = Readonly<Record<string, string | null>>

/** What an entry holds: the templates, or their update times (both cleared by one forget). */
export type CachePart = 'values' | 'times'

/**
 * A cache of override dictionaries.
 *
 * @example
 * const cache = new OverrideCache({ store: manager.store(), ttl: 300, logger })
 */
export class OverrideCache {
  readonly #store: CacheStore
  readonly #ttl: number
  readonly #logger: Logger | undefined

  constructor(options: {
    readonly store: CacheStore
    readonly ttl: number
    readonly logger?: Logger
  }) {
    this.#store = options.store
    this.#ttl = options.ttl
    this.#logger = options.logger
  }

  /** The cached dictionary, or `undefined` (not cached, unreadable, or the cache failed). */
  async get(scope: OverrideScope, locale: string): Promise<Dictionary | undefined> {
    try {
      return readDictionary(await this.#for(scope).get(cacheKey(scope, locale)))
    } catch (error) {
      this.#failed('get', error)
      return undefined
    }
  }

  /** Remember a dictionary. */
  async put(scope: OverrideScope, locale: string, dictionary: Dictionary): Promise<void> {
    try {
      await this.#for(scope).put(cacheKey(scope, locale), { ...dictionary }, this.#ttl)
    } catch (error) {
      this.#failed('put', error)
    }
  }

  /** The cached update times, or `undefined`. */
  async getTimes(scope: OverrideScope, locale: string): Promise<UpdateTimes | undefined> {
    try {
      return readTimes(await this.#for(scope).get(cacheKey(scope, locale, 'times')))
    } catch (error) {
      this.#failed('get', error)
      return undefined
    }
  }

  /** Remember the update times. */
  async putTimes(scope: OverrideScope, locale: string, times: UpdateTimes): Promise<void> {
    try {
      await this.#for(scope).put(cacheKey(scope, locale, 'times'), { ...times }, this.#ttl)
    } catch (error) {
      this.#failed('put', error)
    }
  }

  /** Forget a scope and locale (after a write): the templates and their update times. */
  async forget(scope: OverrideScope, locale: string): Promise<void> {
    try {
      const store = this.#for(scope)
      await store.forget(cacheKey(scope, locale))
      await store.forget(cacheKey(scope, locale, 'times'))
    } catch (error) {
      this.#failed('forget', error)
    }
  }

  #for(scope: OverrideScope): CacheStore {
    if (scope.kind === 'tenant')
      return isTenantScopableStore(this.#store) ? this.#store.forTenant(scope.tenant) : this.#store
    return hasGlobalView(this.#store) ? this.#store.global() : this.#store
  }

  #failed(operation: string, error: unknown): void {
    this.#logger?.warn('translations: the cache failed; reading the database', {
      operation,
      error: errorName(error),
    })
  }
}

/** A store with an app-wide view (the framework's `CacheRepository.global()`). */
function hasGlobalView(store: CacheStore): store is CacheStore & { global(): CacheStore } {
  return typeof (store as { global?: unknown }).global === 'function'
}

/**
 * The cache key of one scope and locale.
 *
 * @example
 * cacheKey({ kind: 'app' }, 'fr') // 'strutvane-translations:v1:app:…'
 */
export function cacheKey(scope: OverrideScope, locale: string, part: CachePart = 'values'): string {
  const owner = scope.kind === 'tenant' ? scope.tenant.toLowerCase() : ''
  const digest = createHash('sha256').update(`${owner}\u0000${locale}`).digest('base64url')
  return `strutvane-translations:v1:${scope.kind}:${part === 'times' ? 't:' : ''}${digest}`
}

/**
 * A cached value as a dictionary, or `undefined` when it isn't one.
 *
 * @example
 * readDictionary({ 'nav.home': 'Accueil' }) // { 'nav.home': 'Accueil' }
 */
export function readDictionary(value: unknown): Dictionary | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const out = Object.create(null) as Record<string, string>
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return undefined
    out[key] = item
  }
  return out
}

/**
 * Cached update times, or `undefined` when the value isn't a key → ISO string / `null` record.
 *
 * @example
 * readTimes({ 'nav.home': '2026-12-28T10:00:00.000Z' })
 */
export function readTimes(value: unknown): UpdateTimes | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const out = Object.create(null) as Record<string, string | null>
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string' && item !== null) return undefined
    out[key] = item
  }
  return out
}
