/**
 * Where a translatable table's records come from, and which policy guards them (RFC §5.2, §7.1,
 * §17 items 1 and 2).
 *
 * Translations hang off a record of an app table, so loading that record with the wrong class (one
 * without the app's global scopes) or authorizing it with the wrong policy would show or change
 * translations the API itself hides. The answer comes from one place, in this order:
 *
 * 1. **The framework's model catalog** (`ModelCatalogToken`, framework 0.6+, RFC-0029 §6): the
 *    class and the policy the API serves the table under, and nothing else. A table the catalog
 *    doesn't know (unknown, two classes, admin-only) is refused: one warning, `404` on the model
 *    routes, `translations_not_translatable` in app code. A `models.<table>.model` the catalog
 *    disagrees with is a configuration error (`translations_invalid_config`), never a guess.
 * 2. **On framework 0.5.8** (no catalog), for app code only: a class the app registered with
 *    `translations().register(Post)` (deprecated on arrival: it goes once the catalog ships), or,
 *    only when the app opted in with `models.<table>.plainRows: true`, a plain class over the
 *    table. The HTTP model routes are **not served** on 0.5.8 (RFC §15 decision 7): without the
 *    catalog the policy would come from a name in the config, which RFC-0029 §6 replaced.
 *
 * **Hidden columns are never translatable:** a listed field the class hides (its `hidden` option,
 * a column marked `.hidden()` / `.secret()`, or a secret-looking name, as the framework's own
 * metadata reports them) stops the table with `translations_invalid_config`, wherever the class
 * is first seen: `register()`, the boot (plain classes), the catalog, or an instance's own class.
 *
 * @module
 */
import * as framework from '@strutvane/framework'
import { type Application, type AuthUser, allows, type Policy } from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import type { Token } from '@strutvane/framework/core'
import { TranslationsError } from './errors.ts'
import { type ModelClassLike, type RowModel, rowModel } from './orm.ts'
import type { TranslatableSettings } from './settings.ts'
import { CHECK_TIMEOUT_MS, withTimeout } from './timeout.ts'

/** One entry of the framework's model catalog, as this package reads it. */
export interface CatalogEntryLike {
  readonly model: object
  readonly policy: Policy<unknown>
}

/**
 * The framework's model catalog, as this package reads it (RFC-0029 §6).
 *
 * @example
 * const catalog: CatalogLike = { forTable: async (table) => (table === 'posts' ? { model: Post, policy } : undefined) }
 */
export interface CatalogLike {
  forTable(table: string): Promise<CatalogEntryLike | undefined>
}

/**
 * The app's model catalog, when the installed framework has one and the app binds it. Framework
 * 0.5.8 exports no `ModelCatalogToken`, so this answers `undefined` there.
 *
 * @example
 * const catalog = catalogOf(app) // undefined on framework 0.5.8
 */
export function catalogOf(app: Application): CatalogLike | undefined {
  // Read by name: the token is new in framework 0.6, and the peer range still allows 0.5.
  const found: unknown = Reflect.get(framework, 'ModelCatalogToken')
  if (typeof found !== 'object' || found === null) return undefined
  const typed = found as Token<CatalogLike>
  return app.container.has(typed) ? app.make(typed) : undefined
}

/**
 * The columns a model class hides from every reader, as the framework reports them: its
 * `metadata()` fields marked `hidden` (the class's `hidden` option, `.hidden()` / `.secret()`
 * columns and secret-looking names) and its `settings().hidden`. A class without those members, or
 * whose metadata can't be read, reports nothing.
 *
 * @example
 * hiddenFieldsOf(User) // Set { 'password', … }
 */
export function hiddenFieldsOf(model: object): ReadonlySet<string> {
  return readHidden(model).hidden
}

/**
 * The hidden fields, and whether the class's metadata could be read at all: a class whose
 * `metadata()` throws (no schema snapshot yet) may hide columns nobody can see yet, so its pass
 * is never cached and the HTTP routes refuse it.
 */
function readHidden(model: object): {
  readonly hidden: ReadonlySet<string>
  readonly known: boolean
} {
  const out = new Set<string>()
  let known = true
  const shape = model as {
    readonly metadata?: unknown
    readonly settings?: unknown
  }
  try {
    if (typeof shape.metadata === 'function') {
      const meta: unknown = shape.metadata.call(model)
      const fields = (meta as { readonly fields?: unknown } | undefined)?.fields
      if (Array.isArray(fields))
        for (const field of fields as readonly unknown[]) {
          const f = field as { readonly name?: unknown; readonly hidden?: unknown }
          if (f.hidden === true && typeof f.name === 'string') out.add(f.name)
        }
    }
  } catch {
    // No metadata for this table (no schema snapshot yet): what it hides is unknown.
    known = false
  }
  try {
    if (typeof shape.settings === 'function') {
      const hidden: unknown = (shape.settings.call(model) as { readonly hidden?: unknown })?.hidden
      if (hidden instanceof Set)
        for (const name of hidden) if (typeof name === 'string') out.add(name)
    }
  } catch {
    // Invalid model options fail where the app uses the class; nothing more is known here.
    known = false
  }
  return { hidden: out, known }
}

/**
 * The fields `user` may read under `policy`, the framework's own field-level read rule (the CRUD
 * API applies it to every record it serves): `undefined` for every field (`before()` answering
 * `true`, no `readableFields`, or it answering `undefined`), else the listed names. A policy that
 * throws, hangs or answers anything else allows no field (fail closed).
 *
 * @example
 * await policyReadableFields(customerPolicy, member) // Set { 'id', 'name' }
 */
export async function policyReadableFields(
  policy: Policy<unknown>,
  user: AuthUser | null,
): Promise<ReadonlySet<string> | undefined> {
  try {
    const answer = await withTimeout(async () => {
      if (policy.before?.(user, 'view') === true) return undefined
      if (typeof policy.readableFields !== 'function') return undefined
      return policy.readableFields(user)
    }, CHECK_TIMEOUT_MS)
    if (answer === undefined) return undefined
    if (Array.isArray(answer) && answer.every((field) => typeof field === 'string'))
      return new Set(answer)
    return new Set()
  } catch {
    return new Set()
  }
}

/**
 * Refuse a class that hides one of the listed fields (see the module docs).
 *
 * @throws TranslationsError `translations_invalid_config`, naming the table and the field
 * @example
 * assertNoHiddenFields('posts', ['title'], Post)
 */
export function assertNoHiddenFields(
  table: string,
  fields: readonly string[],
  model: object,
): void {
  const hidden = hiddenFieldsOf(model)
  const field = fields.find((name) => hidden.has(name))
  if (field === undefined) return
  throw new TranslationsError('translations_invalid_config', {
    message: `config/translations.ts: models.${table}.fields lists ${field}, which the model hides.`,
    hint: `Remove ${field} from models.${table}.fields: a hidden column is never served, so its translations must not be either.`,
  })
}

/** Where a table's records come from. */
export type RecordSourceKind = 'catalog' | 'registered' | 'plain'

/**
 * A table's record source.
 *
 * @example
 * const source = await sources.source('posts')
 * const post = await source?.model.query().find(42)
 */
export interface RecordSource {
  readonly kind: RecordSourceKind
  readonly model: RowModel
  /**
   * May `user` do `ability` on `record` under the catalog's policy? Only a literal `true` allows;
   * a throwing or slow (2 s) policy denies. `undefined` for sources without a policy (0.5.8):
   * those are never served over HTTP.
   */
  readonly may?: (
    ability: 'view' | 'update',
    user: AuthUser | null,
    record: object,
  ) => Promise<boolean>
  /**
   * The fields `user` may read under the catalog's policy (`Policy.readableFields`, as the CRUD
   * API applies it); `undefined` means every field. Absent for sources without a policy.
   */
  readonly readable?: (user: AuthUser | null) => Promise<ReadonlySet<string> | undefined>
}

/** What {@link RecordSources} needs. */
export interface RecordSourcesDeps {
  readonly models: () => Readonly<Record<string, TranslatableSettings>>
  readonly logger: () => Logger
}

/**
 * The record sources of every listed table (see the module docs). The provider hands it the
 * catalog at boot; app code may register classes before or after.
 *
 * @example
 * const sources = new RecordSources({ models: () => settings.models, logger })
 * sources.useCatalog(catalogOf(app))
 */
export class RecordSources {
  readonly #deps: RecordSourcesDeps
  readonly #registered = new Map<string, ModelClassLike>()
  readonly #warned = new Set<string>()
  /** Classes already checked for hidden fields, per table. */
  readonly #checked = new WeakMap<object, Set<string>>()
  #catalog: CatalogLike | undefined

  constructor(deps: RecordSourcesDeps) {
    this.#deps = deps
  }

  /** Use the framework's model catalog (the provider sets it at boot). */
  useCatalog(catalog: CatalogLike | undefined): void {
    this.#catalog = catalog
    if (catalog !== undefined && this.#registered.size > 0) this.#warnRegisterIgnored()
  }

  /** Is the framework's model catalog in use (framework 0.6+)? */
  get usesCatalog(): boolean {
    return this.#catalog !== undefined
  }

  /**
   * Register the app's class for a listed table (framework 0.5.8 only).
   *
   * @deprecated Framework 0.6's `ModelCatalogToken` replaces it (RFC-0029 §6.4): with the catalog
   * bound, registrations are ignored with a warning. Removed after the framework ships it.
   * @throws TranslationsError `translations_not_translatable` (not a model class, or an unlisted
   *   table), `translations_invalid_config` (a class that hides a listed field)
   * @example
   * sources.register(Post)
   */
  register(model: ModelClassLike): void {
    const candidate: unknown = model
    if (typeof candidate !== 'function' || typeof model.table !== 'string')
      throw new TranslationsError('translations_not_translatable')
    const config = this.#config(model.table)
    this.check(config.table, config.fields, model)
    this.#registered.set(config.table, model)
    if (this.#catalog !== undefined) this.#warnRegisterIgnored()
  }

  /**
   * The boot check for framework 0.5.8: every `plainRows` table's plain class must not hide a
   * listed field. (Registered classes are checked when registered, catalog classes when found.)
   *
   * @throws TranslationsError `translations_invalid_config`
   */
  checkPlainRows(): void {
    if (this.#catalog !== undefined) return
    for (const config of Object.values(this.#deps.models()))
      if (config.plainRows && !this.#registered.has(config.table))
        this.check(config.table, config.fields, rowModel(config.table))
  }

  /**
   * The boot check of `models.<table>.model` against the catalog (RFC §5.2: a mismatch stops the
   * boot). Only tables that name a model are asked, so an app that names none keeps the
   * framework's lazy build of the catalog. A catalog that can't answer yet (the framework builds
   * it on first use and may refuse before the app is booted) is checked again on first use, which
   * fails the same way.
   *
   * @throws TranslationsError `translations_invalid_config`
   */
  async verifyConfiguredModels(): Promise<void> {
    if (this.#catalog === undefined) return
    for (const config of Object.values(this.#deps.models())) {
      try {
        await this.source(config.table)
      } catch (error) {
        if (error instanceof TranslationsError) throw error
        // Not answerable yet: checked again on first use.
      }
    }
  }

  /**
   * Refuse `model` when it hides one of `fields` (checked once per class and table).
   *
   * @throws TranslationsError `translations_invalid_config`
   */
  check(table: string, fields: readonly string[], model: object): void {
    const seen = this.#checked.get(model)
    if (seen?.has(table) === true) return
    assertNoHiddenFields(table, fields, model)
    // Metadata not readable yet: what the class hides is unknown, so check again next time.
    if (!readHidden(model).known) return
    const set = seen ?? new Set<string>()
    set.add(table)
    this.#checked.set(model, set)
  }

  /**
   * The source of a listed table's records, or `undefined` when the table is refused (the catalog
   * doesn't know it; on 0.5.8, no class was registered and `plainRows` is off).
   *
   * @throws TranslationsError `translations_invalid_config` (the catalog names another class than
   *   `models.<table>.model`, or its class hides a listed field)
   * @example
   * await sources.source('posts')
   */
  async source(table: string): Promise<RecordSource | undefined> {
    const config = this.#config(table)
    const catalog = this.#catalog
    if (catalog !== undefined) return this.#fromCatalog(catalog, config)
    const registered = this.#registered.get(table)
    if (registered !== undefined)
      return { kind: 'registered', model: registered as unknown as RowModel }
    if (config.plainRows) return { kind: 'plain', model: rowModel(table) }
    return undefined
  }

  async #fromCatalog(
    catalog: CatalogLike,
    config: TranslatableSettings,
  ): Promise<RecordSource | undefined> {
    const entry = await catalog.forTable(config.table)
    if (entry === undefined) {
      this.#warnOnce(
        `unknown:${config.table}`,
        'translations: the model catalog has no single model for a translatable table',
        {
          table: config.table,
          hint: "The table is refused. Serve it with a resource controller, or register its model with app.make(ModelCatalogToken).register(Model) in a provider's register().",
        },
      )
      return undefined
    }
    const name = (entry.model as { readonly name?: unknown }).name
    if (config.modelConfigured && name !== config.model) {
      const error = new TranslationsError('translations_invalid_config', {
        message: `config/translations.ts: models.${config.table}.model names ${config.model}, but the app serves the table with another class.`,
        hint: `Set models.${config.table}.model to the class the app serves ${config.table} with, or leave it out.`,
      })
      this.#warnOnce(`mismatch:${config.table}`, error.message, { table: config.table }, 'error')
      throw error
    }
    this.check(config.table, config.fields, entry.model)
    if (!readHidden(entry.model).known) {
      // The routes serve record data: a class whose hidden columns can't be read is refused.
      this.#warnOnce(
        `unknown-metadata:${config.table}`,
        'translations: the model’s metadata can not be read; its table is refused',
        { table: config.table },
      )
      return undefined
    }
    const policy = entry.policy
    return {
      kind: 'catalog',
      model: entry.model as unknown as RowModel,
      readable: (user) => policyReadableFields(policy, user),
      may: async (ability, user, record) => {
        try {
          const answer = await withTimeout(
            () => allows(policy, ability, user, record),
            CHECK_TIMEOUT_MS,
          )
          return answer === true
        } catch {
          return false
        }
      },
    }
  }

  /** The settings of a listed table. */
  config(table: string): TranslatableSettings {
    return this.#config(table)
  }

  #config(table: string): TranslatableSettings {
    const models = this.#deps.models()
    const found = Object.hasOwn(models, table) ? models[table] : undefined
    if (found === undefined) throw new TranslationsError('translations_not_translatable')
    return found
  }

  #warnRegisterIgnored(): void {
    this.#warnOnce(
      'register-ignored',
      'translations: register() is ignored when the model catalog is bound',
      {
        hint: "Register models no route serves with app.make(ModelCatalogToken).register(Model) in a provider's register().",
      },
    )
  }

  #warnOnce(
    key: string,
    message: string,
    fields: Readonly<Record<string, unknown>>,
    level: 'warn' | 'error' = 'warn',
  ): void {
    if (this.#warned.has(key)) return
    this.#warned.add(key)
    this.#deps.logger()[level](message, fields)
  }
}
