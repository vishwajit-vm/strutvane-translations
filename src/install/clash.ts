/**
 * The table-name clash check `node strut install:translations` runs before it writes anything
 * (RFC-0039 §9, as RFC-0018 decided for settings): the package's tables have **fixed names**,
 * `translation_overrides` and `tenant_translation_overrides`, and when the app already declares a
 * table with either name the installer **refuses**, naming the clash. It never shares or overwrites
 * that table: mixing its rows with ours, or a second `schema.create(…)` failing at
 * `node strut migrate` after the install "succeeded", are both worse than refusing up front.
 *
 * Adapted from `@strutvane/feature-flags`' and `@strutvane/settings`' `install/clash.ts` (add-ons
 * never import each other); the shared check belongs in the framework's devkit (RFC-0034 §11
 * gap 8).
 *
 * **What counts as declaring a table** (every `.ts`/`.mts`/`.cts`/`.js`/`.mjs`/`.cjs` file under
 * `database/migrations/` and `app/models/`, at any depth up to 8): a schema or query-builder call
 * (`schema.create('x', …)`, `schema.table('x')`, either name of `schema.rename(…)`), a model
 * (`Model('x', …)`), or raw SQL (`CREATE TABLE [IF NOT EXISTS] x`, quoted or schema-qualified).
 * The package's own migration is skipped, so running the installer again changes nothing.
 *
 * **Fail closed:** a folder or file that exists but can't be read refuses the install too: an
 * unchecked file could hold the clash.
 *
 * @module
 */
import type { Dirent } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { OVERRIDES_TABLE, TENANT_OVERRIDES_TABLE } from '../names.ts'

/** The tables the package creates. Fixed names: no installer option renames them. */
export const PACKAGE_TABLES: readonly string[] = Object.freeze([
  OVERRIDES_TABLE,
  TENANT_OVERRIDES_TABLE,
])

/** The folders (relative to the project root) where an app declares tables. */
export const TABLE_DECLARATION_DIRS: readonly string[] = Object.freeze([
  'database/migrations',
  'app/models',
])

const SOURCE_FILE = /\.(?:[cm]?ts|[cm]?js)$/
const MAX_DEPTH = 8

/** `.create('a'` / `.table('a'` / `.rename('a', 'b'`: the first one or two string arguments. */
const BUILDER_CALL =
  /\.\s*(?:create|table|rename)\s*\(\s*(['"`])([^'"`\n]+)\1(?:\s*,\s*(['"`])([^'"`\n]+)\3)?/g

/** `Model('a'`: a model class over a table. */
const MODEL_CALL = /\bModel\s*\(\s*(['"`])([^'"`\n]+)\1/g

/** `CREATE TABLE [IF NOT EXISTS] [schema.]name`, quoted with `"`, `` ` `` or `[ ]`, or bare. */
const CREATE_TABLE_SQL =
  /\bcreate\s+(?:temporary\s+|temp\s+)?table\s+(?:if\s+not\s+exists\s+)?((?:[`"[]?\w+[`"\]]?\.)?[`"[]?\w+[`"\]]?)/gi

/**
 * One table the app already declares under a name the package needs.
 *
 * @example
 * const clash: TableClash = { table: 'translation_overrides', path: 'database/migrations/2026_01_01_flags.ts' }
 */
export interface TableClash {
  readonly table: string
  /** The project-relative POSIX path of the file that declares it. */
  readonly path: string
}

/**
 * Why the install stopped: a clash (`translations_table_clash`), a file that couldn't be read
 * (`translations_scan_failed`), or tenancy it couldn't read (`translations_tenancy_unknown`). The message names the table and file and says how to fix it.
 *
 * @example
 * if (error instanceof TranslationsInstallError) log(error.message)
 */
export class TranslationsInstallError extends Error {
  override readonly name = 'TranslationsInstallError'
  readonly code:
    | 'translations_table_clash'
    | 'translations_scan_failed'
    | 'translations_tenancy_unknown'

  constructor(code: TranslationsInstallError['code'], message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.code = code
  }
}

/** `public.Translation_Overrides`, `"x"`, `` `x` ``, `[x]` → the bare lowercase name. */
function bareName(name: string): string {
  const last = name.split('.').at(-1) ?? name
  return last
    .replace(/[`"[\]]/g, '')
    .trim()
    .toLowerCase()
}

/**
 * The package's table names that `source` declares, each once, in {@link PACKAGE_TABLES} order.
 *
 * @example
 * packageTablesIn("schema.create('translation_overrides', (t) => {})") // ['translation_overrides']
 * packageTablesIn("t.string('translation_overrides')") // []
 */
export function packageTablesIn(source: string): string[] {
  const named = new Set<string>()
  for (const match of source.matchAll(BUILDER_CALL)) {
    if (match[2] !== undefined) named.add(bareName(match[2]))
    if (match[4] !== undefined) named.add(bareName(match[4]))
  }
  for (const match of source.matchAll(MODEL_CALL))
    if (match[2] !== undefined) named.add(bareName(match[2]))
  for (const match of source.matchAll(CREATE_TABLE_SQL))
    if (match[1] !== undefined) named.add(bareName(match[1]))
  return PACKAGE_TABLES.filter((table) => named.has(table))
}

function scanFailed(path: string, error: unknown): TranslationsInstallError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'error'
  return new TranslationsInstallError(
    'translations_scan_failed',
    `install:translations could not read ${path} (${code}) to check for a table-name clash; fix its permissions and run it again.`,
    error,
  )
}

async function entriesOf(root: string, dir: string): Promise<Dirent[] | undefined> {
  try {
    return await readdir(join(root, ...dir.split('/')), { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw scanFailed(dir, error)
  }
}

async function scanDir(
  root: string,
  dir: string,
  skip: ReadonlySet<string>,
  depth: number,
  found: TableClash[],
): Promise<void> {
  const entries = await entriesOf(root, dir)
  if (entries === undefined) return
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || depth >= MAX_DEPTH) continue
      await scanDir(root, path, skip, depth + 1, found)
      continue
    }
    if (!SOURCE_FILE.test(entry.name) || skip.has(path)) continue
    let source: string
    try {
      source = await readFile(join(root, ...path.split('/')), 'utf8')
    } catch (error) {
      throw scanFailed(path, error)
    }
    for (const table of packageTablesIn(source)) found.push({ table, path })
  }
}

/**
 * Every place the app already declares one of the package's tables, in path order. `ownPaths`
 * (the package's migration) are skipped.
 *
 * @throws TranslationsInstallError `translations_scan_failed`
 * @example
 * await findTableClashes('/srv/shop', ['database/migrations/2026_12_28_000000_create_translation_overrides_table.ts'])
 */
export async function findTableClashes(
  projectRoot: string,
  ownPaths: readonly string[],
): Promise<TableClash[]> {
  const skip = new Set(ownPaths)
  const found: TableClash[] = []
  for (const dir of TABLE_DECLARATION_DIRS) await scanDir(projectRoot, dir, skip, 0, found)
  return found
}

/**
 * Refuse the install when the app already declares one of the package's tables (fail closed).
 *
 * @throws TranslationsInstallError `translations_table_clash` or `translations_scan_failed`
 * @example
 * await assertNoTableClash(ctx.projectRoot, [MIGRATION_PATH])
 */
export async function assertNoTableClash(
  projectRoot: string,
  ownPaths: readonly string[],
): Promise<void> {
  const clashes = await findTableClashes(projectRoot, ownPaths)
  const first = clashes[0]
  if (first === undefined) return
  const others = clashes
    .slice(1)
    .map((clash) => `"${clash.table}" in ${clash.path}`)
    .join(', ')
  throw new TranslationsInstallError(
    'translations_table_clash',
    `install:translations needs the table "${first.table}", which the app already declares in ${first.path}.${others === '' ? '' : ` Also: ${others}.`} Rename the app's table (a migration with schema.rename), then run the installer again; nothing was changed.`,
  )
}
