/**
 * The one bridge from the framework's ORM to the narrow shapes this package uses.
 *
 * **Why a bridge?** `Model(table)` is typed against the app's generated `TableRegistry`, which a
 * package can't see (and must not augment). So the package calls `Model` through this one audited
 * cast and describes only the members it calls. At runtime it is the real ORM: tenant scope,
 * row-level security on PostgreSQL, typed keys, the connection of the current app. RFC-0029 §10
 * (`packageModel`, framework 0.6.0) replaces the cast (RFC §11 gap 8).
 *
 * @module
 */
import { Model } from '@strutvane/framework/database'

/** A row as a model instance: its columns as properties. */
export interface Row {
  readonly [column: string]: unknown
  save(): Promise<unknown>
  delete(): Promise<void>
}

/**
 * The query-builder members this package uses.
 *
 * @example
 * const rows = await Overrides.query().where('locale', 'fr').get()
 */
export interface RowQuery {
  where(column: string, value: unknown): RowQuery
  where(column: string, operator: '<' | '>' | '=' | '!=', value: unknown): RowQuery
  whereIn(column: string, values: readonly unknown[]): RowQuery
  whereStartsWith(column: string, prefix: string): RowQuery
  orderBy(column: string, direction: 'asc' | 'desc'): RowQuery
  limit(count: number): RowQuery
  get(): Promise<Row[]>
  first(): Promise<Row | undefined>
  find(key: unknown): Promise<Row | undefined>
}

/** A column of the app's schema snapshot, as far as this package reads it. */
export interface ColumnFacts {
  readonly kind: string
  readonly tenant?: boolean
}

/**
 * The model-class members this package uses.
 *
 * @example
 * await Overrides.forceCreate({ locale: 'fr', key: 'nav.home', value: 'Accueil' })
 */
export interface RowModel {
  readonly table: string
  query(): RowQuery
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<Row>
  transaction<T>(work: () => Promise<T>): Promise<T>
  /** The table's facts from the app's schema snapshot (throws when the table isn't in it). */
  info(): { readonly columns: ReadonlyMap<string, ColumnFacts> }
}

/**
 * An app's model class, as far as registering it needs (`Post`, a class from `Model('posts')`).
 *
 * @example
 * const model: ModelClassLike = Post
 */
export interface ModelClassLike {
  readonly table: string
  readonly prototype: object
}

type UntypedModel = (table: string, options?: Readonly<Record<string, unknown>>) => RowModel

const untyped = Model as unknown as UntypedModel

/**
 * A model class for `table` (the real ORM `Model`), described by {@link RowModel}.
 *
 * @example
 * const Overrides = rowModel('translation_overrides')
 */
export function rowModel(table: string): RowModel {
  return untyped(table)
}

/**
 * The app's registered class as a {@link RowModel} (its global scopes and connection apply).
 *
 * @example
 * const Posts = asRowModel(Post)
 */
export function asRowModel(model: ModelClassLike): RowModel {
  return model as unknown as RowModel
}

/**
 * The columns of `table` in the app's schema snapshot, or `undefined` when it isn't there.
 *
 * @example
 * columnsOf('posts')?.get('title')?.kind // 'string'
 */
export function columnsOf(table: string): ReadonlyMap<string, ColumnFacts> | undefined {
  try {
    return rowModel(table).info().columns
  } catch {
    return undefined
  }
}
