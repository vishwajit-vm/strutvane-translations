/**
 * Where string overrides live (RFC §3.1): `translation_overrides` for app-wide overrides and
 * `tenant_translation_overrides` for a tenant's, both through the framework's ORM.
 *
 * - The tenant table is only ever read inside its tenant: the ORM pins the tenant on every
 *   statement and PostgreSQL's row-level security is the second lock. A call for one tenant while
 *   another is active is refused (`translations_tenant_required`), never run in the wrong one.
 * - Writes are idempotent upserts on the unique `(locale, key)` index: two writers racing settle on
 *   the index and the loser updates the winner's row.
 * - Values arrive validated (`src/validate.ts`); this module never builds SQL by hand.
 *
 * @module
 */
import { currentTenant, runWithTenant } from '@strutvane/framework/database'
import type { Dictionary, OverrideScope } from './cache.ts'
import { isUniqueViolation, TranslationsError } from './errors.ts'
import { OVERRIDES_TABLE, TENANT_OVERRIDES_TABLE } from './names.ts'
import { type Row, type RowModel, rowModel } from './orm.ts'

/** The most override rows one (scope, locale) read returns. */
export const MAX_ROWS = 50_000

/**
 * One stored override.
 *
 * @example
 * const record: OverrideRecord = { key: 'nav.home', value: 'Accueil', updatedAt: '2026-12-28T10:00:00.000Z', updatedBy: '7' }
 */
export interface OverrideRecord {
  readonly key: string
  readonly value: string
  readonly updatedAt: string | null
  readonly updatedBy: string | null
}

/**
 * The override tables.
 *
 * @example
 * const store = new OverrideStore()
 * await store.upsert({ kind: 'app' }, 'fr', 'nav.home', 'Accueil', '7')
 */
export class OverrideStore {
  /** Every override of a scope and locale, sorted by key. */
  rows(scope: OverrideScope, locale: string): Promise<OverrideRecord[]> {
    return this.#in(scope, async (model) => {
      const rows = await model
        .query()
        .where('locale', locale)
        .orderBy('key', 'asc')
        .limit(MAX_ROWS)
        .get()
      return rows.map(recordOf)
    })
  }

  /** The overrides of a scope and locale as a dictionary. */
  async load(scope: OverrideScope, locale: string): Promise<Dictionary> {
    const out = Object.create(null) as Record<string, string>
    for (const row of await this.rows(scope, locale)) out[row.key] = row.value
    return out
  }

  /** One override, or `undefined`. */
  find(scope: OverrideScope, locale: string, key: string): Promise<OverrideRecord | undefined> {
    return this.#in(scope, async (model) => {
      const row = await match(model, locale, key)
      return row === undefined ? undefined : recordOf(row)
    })
  }

  /** Insert or update one override. */
  upsert(
    scope: OverrideScope,
    locale: string,
    key: string,
    value: string,
    by: string | null,
  ): Promise<OverrideRecord> {
    return this.#in(scope, (model) => upsertIn(model, locale, key, value, by))
  }

  /**
   * Write many overrides of one locale in one transaction (all or nothing). With `replace`, the
   * scope's other overrides of the locale are removed.
   */
  write(
    scope: OverrideScope,
    locale: string,
    entries: Readonly<Record<string, string>>,
    options: { readonly replace: boolean; readonly by: string | null },
  ): Promise<{ readonly written: number; readonly removed: number }> {
    return this.#in(scope, (model) =>
      model.transaction(async () => {
        let removed = 0
        if (options.replace) {
          const existing = await model.query().where('locale', locale).limit(MAX_ROWS).get()
          for (const row of existing)
            if (!Object.hasOwn(entries, String(row['key']))) {
              await row.delete()
              removed += 1
            }
        }
        let written = 0
        for (const [key, value] of Object.entries(entries)) {
          await upsertIn(model, locale, key, value, options.by)
          written += 1
        }
        return { written, removed }
      }),
    )
  }

  /** Remove one override; `false` when there was none. */
  remove(scope: OverrideScope, locale: string, key: string): Promise<boolean> {
    return this.#in(scope, async (model) => {
      const row = await match(model, locale, key)
      if (row === undefined) return false
      await row.delete()
      return true
    })
  }

  /** Run `work` on the scope's model, inside the scope's tenant for the tenant table. */
  #in<T>(scope: OverrideScope, work: (model: RowModel) => Promise<T>): Promise<T> {
    if (scope.kind === 'app') return work(rowModel(OVERRIDES_TABLE))
    const active = currentTenant()
    if (active !== undefined && active.toLowerCase() !== scope.tenant.toLowerCase())
      return Promise.reject(new TranslationsError('translations_tenant_required'))
    const model = rowModel(TENANT_OVERRIDES_TABLE)
    return active !== undefined ? work(model) : runWithTenant(scope.tenant, () => work(model))
  }
}

async function upsertIn(
  model: RowModel,
  locale: string,
  key: string,
  value: string,
  by: string | null,
): Promise<OverrideRecord> {
  const existing = await match(model, locale, key)
  if (existing !== undefined) return update(existing, value, by)
  try {
    // Its own savepoint: a unique violation must not abort an outer PostgreSQL transaction.
    const created = await model.transaction(() =>
      model.forceCreate({ locale, key, value, updated_by: by }),
    )
    return recordOf(created)
  } catch (error) {
    if (!isUniqueViolation(error)) throw error
    const winner = await match(model, locale, key)
    if (winner === undefined) throw error
    return update(winner, value, by)
  }
}

function match(model: RowModel, locale: string, key: string): Promise<Row | undefined> {
  return model.query().where('locale', locale).where('key', key).first()
}

async function update(row: Row, value: string, by: string | null): Promise<OverrideRecord> {
  Object.assign(row, { value, updated_by: by })
  await row.save()
  return recordOf(row)
}

function recordOf(row: Row): OverrideRecord {
  const by = row['updated_by']
  return Object.freeze({
    key: String(row['key']),
    value: String(row['value']),
    updatedAt: isoOf(row['updated_at']),
    updatedBy: typeof by === 'string' && by !== '' ? by : null,
  })
}

/**
 * A stored time as ISO 8601, or `null`.
 *
 * @example
 * isoOf(new Date(0)) // '1970-01-01T00:00:00.000Z'
 */
export function isoOf(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value === 'string' || typeof value === 'number') {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  return null
}
