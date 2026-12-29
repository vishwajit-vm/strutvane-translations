/**
 * Shared test setup: a real booted v2 `Application` with the translations provider, a real
 * database (SQLite through `node:sqlite`, or PGlite: real PostgreSQL in WebAssembly), the app's
 * migrations plus the installer's override migration and generated side tables, replayed through
 * the framework's real migration sandbox and run with its real migrator (so the tenant variant
 * gets composite foreign keys and, on PostgreSQL, the ADR-0007 row-level-security policies).
 *
 * Tables: `posts` (integer ids, soft deletes, tenant), `projects` (UUID ids, tenant) and
 * `countries` (integer ids, global even with tenancy), each with its side table (per tenant
 * whenever tenancy is on, the global parent's too). Code catalogs: {@link APP_MESSAGES}.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import {
  Application,
  type AuthUser,
  DatabaseConnectionToken,
  defineConfig,
  type Policy,
  ServiceProvider,
} from '@strutvane/framework'
import {
  type Actor,
  type Decision,
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type LogFields,
  type Logger,
  type LogLevel,
  type Permission,
  type PermissionProvider,
} from '@strutvane/framework/contracts'
import {
  type Clock,
  ClockToken,
  defineMessages,
  HooksToken,
  LoggerToken,
  type MessageCatalog,
  PermissionProviderToken,
} from '@strutvane/framework/core'
import {
  Connection,
  Model,
  pgliteDriver,
  registerSchema,
  replayInSandbox,
  runMigrations,
  runWithoutTenant,
  runWithTenant,
  sql,
  sqliteDriver,
  unsafeRaw,
} from '@strutvane/framework/database'
import { afterEach } from 'vitest'
import {
  MIGRATION_FILE_NAME,
  migrationSource,
  sideTableMigrationSource,
} from '../../src/install/stubs.ts'
import { TranslationsServiceProvider } from '../../src/provider.ts'
import type { CatalogEntryLike, CatalogLike } from '../../src/records.ts'
import type { TranslationService } from '../../src/service.ts'
import { translations } from '../../src/translations.ts'

/** A generated 32-byte key (never a fixed test value). */
export const APP_KEY: string = `base64:${randomBytes(32).toString('base64')}`

/** Tenant ids (the framework requires UUIDs). */
export const TENANT_A = '01937e2a-0000-7000-8000-00000000000a'
export const TENANT_B = '01937e2a-0000-7000-8000-00000000000b'

/** The app's own code catalogs in the tests. */
export const APP_MESSAGES: readonly MessageCatalog[] = [
  defineMessages('en', {
    'nav.home': 'Home',
    'nav.settings': 'Settings',
    'invoices.created': 'Invoice {number} created.',
    'cart.items': '{count, plural, one {# item} other {# items}} in {place}',
    'help.notice': 'Read the <b>terms</b> first.',
    'html.notice': 'Read the <b>terms</b> first.',
  }),
  defineMessages('fr', { 'nav.home': 'Accueil' }),
  defineMessages('pt', { 'nav.home': 'Início' }),
]

/** A logger that keeps every entry. */
export class MemoryLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = []
  trace(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'trace', message, fields })
  }
  debug(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'debug', message, fields })
  }
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', message, fields })
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', message, fields })
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', message, fields })
  }
  fatal(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'fatal', message, fields })
  }
  child(): Logger {
    return this
  }
  isLevelEnabled(): boolean {
    return true
  }
  async flush(): Promise<void> {}
  /** Messages at one level. */
  messages(level: LogLevel): string[] {
    return this.entries.filter((e) => e.level === level).map((e) => e.message)
  }
}

/** A clock that only moves when told to. */
export class StepClock implements Clock {
  #now: number
  constructor(start: number = Date.UTC(2026, 11, 28, 10, 0, 0)) {
    this.#now = start
  }
  now(): number {
    return this.#now
  }
  advance(ms: number): void {
    this.#now += ms
  }
}

const temps: string[] = []
const cleanups: (() => Promise<void>)[] = []

/** A fresh temp folder, removed after the test. */
export function tempDir(prefix = 'translations-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** An actor for `call()`; `tenantId` becomes the request's tenant (the test hook below). */
export function actor(id: string, roles: readonly string[] = [], tenantId?: string): Actor {
  return {
    id,
    type: 'user',
    roles: [...roles],
    attrs: {},
    ...(tenantId === undefined ? {} : { tenantId }),
  } as Actor
}

/** One permission check the test provider saw. */
export interface SeenCheck {
  readonly actor: string | undefined
  readonly permission: Permission
  readonly context: Readonly<Record<string, unknown>> | undefined
}

/**
 * A permission provider like an app's role map: `viewer` may view, `translator` may view and
 * update, anything else is denied. `mode` makes it throw, hang or answer oddly.
 */
export class RolePermissions implements PermissionProvider {
  readonly seen: SeenCheck[] = []
  mode: 'normal' | 'throw' | 'hang' | 'odd' = 'normal'
  async can(
    who: Actor | null,
    action: Permission,
    _resource?: unknown,
    context?: Readonly<Record<string, unknown>>,
  ): Promise<Decision> {
    this.seen.push({ actor: who?.id, permission: action, context })
    if (this.mode === 'throw') throw new Error('permission store down')
    if (this.mode === 'hang') return new Promise<Decision>(() => undefined)
    if (this.mode === 'odd') return { allowed: 'yes', reason: 'odd' } as unknown as Decision
    const roles = who?.roles ?? []
    const allowed =
      (action === 'translations.view' &&
        (roles.includes('viewer') || roles.includes('translator'))) ||
      (action === 'translations.update' && roles.includes('translator')) ||
      // A per-locale grant: French only.
      (roles.includes('fr-translator') &&
        (action === 'translations.view' ||
          (action === 'translations.update' && context?.['locale'] === 'fr')))
    return { allowed, reason: allowed ? 'allow:test' : 'default-deny' }
  }
  async filterFor(): Promise<never> {
    throw new Error('not used')
  }
}

/** A row as the tests read it. */
export interface Row {
  readonly [column: string]: unknown
  save(): Promise<unknown>
  delete(): Promise<void>
  forceDelete(): Promise<void>
}

/** The query members the tests use. */
export interface TestQuery {
  whereHas(name: string, constrain: (query: never) => void): TestQuery
  orderBy(column: string, direction: 'asc' | 'desc'): TestQuery
  get(): Promise<Row[]>
}

/** The model-class members the tests use (the registry types are the app's, not ours). */
export interface TestModel {
  readonly table: string
  readonly prototype: object
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<Row>
  find(key: unknown): Promise<Row | undefined>
  query(): TestQuery
}

type UntypedModel = (table: string, options?: Readonly<Record<string, unknown>>) => TestModel

const untyped = Model as unknown as UntypedModel

/** The side table of posts, as an app would write its model. */
export const PostTranslation: TestModel = untyped('post_translations')

type ModelBaseShape = new () => { hasMany(...args: readonly unknown[]): unknown }

/** `posts`, with the one-line relation `whereTranslation` uses. */
export const Post: TestModel = (() => {
  const Base = untyped('posts') as unknown as ModelBaseShape
  class PostModel extends Base {
    /** An app-level rule the package must honour once the class is registered. */
    static globalScopes = {
      hideArchived: (query: { where(column: string, operator: string, value: unknown): unknown }) =>
        query.where('title', '!=', 'archived'),
    }
    translations(): unknown {
      return this.hasMany(PostTranslation, 'post_id')
    }
  }
  return PostModel as unknown as TestModel
})()

/** `projects` (UUID ids). */
export const Project: TestModel = untyped('projects')

/** `countries`: a global table (shared by every tenant). */
export const Country: TestModel = untyped('countries')

function has(user: AuthUser | null, role: string): boolean {
  return user !== null && (user as Actor).roles.includes(role)
}

/**
 * A model catalog like framework 0.6's: `posts` and `projects` with the policies the API serves
 * them under; `only` limits it (a table left out answers `undefined`, as an admin-only one does).
 */
export function testCatalog(
  entries: Readonly<Record<string, CatalogEntryLike>> = {
    posts: { model: Post, policy: postPolicy as never },
    projects: { model: Project, policy: openPolicy as never },
  },
): CatalogLike & { readonly asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    async forTable(table) {
      asked.push(table)
      return Object.hasOwn(entries, table) ? entries[table] : undefined
    },
  }
}

/** Posts: admins see and change everything; owners see theirs and change them unless `readonly`. */
export const postPolicy: Policy<Row> = {
  view(user, post) {
    return has(user, 'admin') || (user !== null && post['owner_id'] === String(user.id))
  },
  update(user, post) {
    return (
      has(user, 'admin') ||
      (user !== null && post['owner_id'] === String(user.id) && !has(user, 'readonly'))
    )
  },
}

/** Projects: every signed-in user. */
export const openPolicy: Policy<Row> = {
  view: (user) => user !== null,
  update: (user) => user !== null,
}

const APP_TABLES = (
  tenancy: boolean,
): string => `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('posts', (t) => {
      t.id()
${tenancy ? '      t.tenant()\n' : ''}      t.string('title')
      t.text('body').nullable()
      t.string('owner_id').nullable()
      t.integer('views').default(0)
      t.timestamps()
      t.softDeletes()
    })
    schema.create('projects', (t) => {
      t.uuid('id').primary()
${tenancy ? '      t.tenant()\n' : ''}      t.string('name')
    })
    schema.create(
      'countries',
      (t) => {
        t.id()
        t.string('name')
      },
      { global: true },
    )
  },
  down(schema) {
    schema.dropIfExists('countries')
    schema.dropIfExists('projects')
    schema.dropIfExists('posts')
  },
})
`

type Replay = Awaited<ReturnType<typeof replayInSandbox>>
const replays = new Map<string, Promise<Replay>>()

/**
 * The replayed migrations for a variant (the sandbox runs once per variant per file).
 * `globalSides`: the countries side table is created `{ global: true }` without a tenant column
 * (a hand-written or pre-tenancy setup the package must refuse in a tenancy app).
 */
function replayFor(tenancy: boolean, globalSides = false): Promise<Replay> {
  const variant = `${tenancy}:${globalSides}`
  let found = replays.get(variant)
  if (found === undefined) {
    found = (async () => {
      const dir = mkdtempSync(join(tmpdir(), 'translations-migrations-'))
      writeFileSync(join(dir, '2026_01_01_000000_create_app_tables.ts'), APP_TABLES(tenancy))
      writeFileSync(join(dir, MIGRATION_FILE_NAME), migrationSource(tenancy))
      const sides = [
        { table: 'posts', sideTable: 'post_translations', foreignKey: 'post_id', keyKind: 'id' },
        {
          table: 'projects',
          sideTable: 'project_translations',
          foreignKey: 'project_id',
          keyKind: 'uuid',
        },
        {
          table: 'countries',
          sideTable: 'country_translations',
          foreignKey: 'country_id',
          keyKind: 'id',
        },
      ] as const
      for (const [index, spec] of sides.entries()) {
        const global = globalSides && spec.table === 'countries'
        const source = sideTableMigrationSource({ ...spec, tenancy: tenancy && !global })
        writeFileSync(
          join(dir, `2026_12_29_00000${index}_create_${spec.sideTable}_table.ts`),
          global
            ? source.replace('{ internal: true }', '{ global: true, internal: true }')
            : source,
        )
      }
      try {
        // 60 s instead of the default 10 s: on a loaded machine the sandbox child alone can take
        // longer than 10 s to start.
        return await replayInSandbox(dir, { timeoutMs: 60_000 })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })()
    replays.set(variant, found)
  }
  return found
}

/** Database engines the suites run on. */
export type EngineName = 'sqlite' | 'pglite'

/** Options for {@link translationsApp}. */
export interface TranslationsAppOptions {
  readonly engine?: EngineName
  readonly tenancy?: boolean
  /** `config/translations.ts`; default: en/fr/pt-BR/de, posts and projects. `null`: no config. */
  readonly settings?: Readonly<Record<string, unknown>> | null
  /** Skip creating the tables. */
  readonly tables?: boolean
  /** Tables left out of the schema snapshot (the database still has them). */
  readonly hiddenTables?: readonly string[]
  /** Run as a non-owner role after migrating (PostgreSQL: row-level security applies). */
  readonly runtimeRole?: boolean
  /** The permission provider; `null`: none bound. */
  readonly permissions?: RolePermissions | null
  /** Register the app's `Post` and `Project` classes with the service (default `false`). */
  readonly registerModels?: boolean
  /**
   * The framework's model catalog (framework 0.6+, RFC-0029 §6), which 0.5.8 doesn't have: `true`
   * (default) answers `Post` / `Project` with their policies, `false` none (the 0.5.8 path), or
   * a catalog of the test's own.
   */
  readonly catalog?: boolean | CatalogLike
  /** Extra providers (for example a cache manager). */
  readonly providers?: readonly (new () => ServiceProvider)[]
  /** Extra config files. */
  readonly config?: Readonly<Record<string, unknown>>
  /**
   * Leave the `tenancy` config key out and write this as `config/tenancy.ts` instead (the
   * runtime's second source), or `null` for neither.
   */
  readonly tenancyFile?: string | null
  /** The countries side table is global (no tenant column) even with tenancy. */
  readonly globalSideTables?: boolean
  /** More code catalogs the app loads. */
  readonly messages?: readonly MessageCatalog[]
}

/** What {@link translationsApp} returns. */
export interface TranslationsApp {
  readonly app: Application
  readonly logger: MemoryLogger
  readonly clock: StepClock
  readonly connection: Connection
  readonly basePath: string
  readonly permissions: RolePermissions | null
  /** Call the app's API as `actor` (anonymous by default). */
  call(
    method: string,
    path: string,
    init?: {
      readonly actor?: Actor | null
      readonly body?: unknown
      readonly raw?: string
      readonly headers?: Record<string, string>
    },
  ): Promise<Response>
  /** Call and parse JSON. */
  json(
    method: string,
    path: string,
    init?: {
      readonly actor?: Actor | null
      readonly body?: unknown
      readonly headers?: Record<string, string>
    },
  ): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }>
  /** Run `work` inside the app, in `tenant` when given, with the app's translation service. */
  as<T>(tenant: string | undefined, work: (service: TranslationService) => Promise<T>): Promise<T>
  /** Run raw SQL as the connection's role, outside any tenant (test inspection). */
  raw(statement: ReturnType<typeof sql>): Promise<Record<string, unknown>[]>
}

/** The default config of the suites. */
export const DEFAULT_SETTINGS: Readonly<Record<string, unknown>> = {
  locales: ['en', 'fr', 'pt-BR', 'de'],
  fallbackLocale: 'en',
  models: { posts: { fields: ['title', 'body'] }, projects: { fields: ['name'] } },
  html: ['html.'],
}

/** A real Application with the translations provider, booted (APP_ENV=testing). */
export async function translationsApp(
  options: TranslationsAppOptions = {},
): Promise<TranslationsApp> {
  const tenancy = options.tenancy ?? false
  const engine = options.engine ?? 'sqlite'
  const basePath = tempDir('translations-app-')
  mkdirSync(join(basePath, 'storage', 'framework'), { recursive: true })
  mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
  if (typeof options.tenancyFile === 'string') {
    mkdirSync(join(basePath, 'config'), { recursive: true })
    writeFileSync(join(basePath, 'config', 'tenancy.ts'), options.tenancyFile)
  }
  const replay = await replayFor(tenancy, options.globalSideTables === true)
  const connection =
    engine === 'sqlite'
      ? new Connection(sqliteDriver(':memory:'))
      : new Connection(pgliteDriver(await PGlite.create()))
  cleanups.push(() => connection.close())
  if (options.tables !== false) await runMigrations(connection, replay)
  if (options.runtimeRole === true && engine === 'pglite') {
    await runWithoutTenant('test setup', async () => {
      await connection.run(sql`CREATE ROLE app_runtime NOLOGIN`)
      await connection.run(sql`GRANT USAGE ON SCHEMA public TO app_runtime`)
      await connection.run(
        sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(
        sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(sql`SET ROLE app_runtime`)
    })
  }
  registerSchema({
    version: 1,
    tables:
      options.tables === false
        ? {}
        : Object.fromEntries(
            replay.state.tables
              .filter((table) => !(options.hiddenTables ?? []).includes(table.name))
              .map((table) => [table.name, table]),
          ),
  })
  const registerModels = options.registerModels ?? false
  const catalog =
    options.catalog === false
      ? undefined
      : options.catalog === undefined || options.catalog === true
        ? testCatalog()
        : options.catalog
  class Provider extends TranslationsServiceProvider {
    protected override modelCatalog(): CatalogLike | undefined {
      return catalog
    }
  }
  class TestProvider extends ServiceProvider {
    override register(app: Application): void {
      for (const catalog of [...APP_MESSAGES, ...(options.messages ?? [])]) app.addMessages(catalog)
    }
    override boot(app: Application): void {
      // The auth package's job in a real app: the actor's tenant becomes the request's tenant.
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        (payload) => {
          const p = payload as HttpRequestHookPayload
          const tenantId = (p.actor as { tenantId?: string } | null)?.tenantId
          if (tenantId === undefined) return undefined
          return { ...p, tenant: { id: tenantId } } as HttpRequestHookPayload
        },
        { name: 'test.tenant' },
      )
      if (registerModels)
        for (const model of [Post, Project])
          if (Object.hasOwn(translations().settings.models, model.table))
            translations().register(model)
    }
  }
  const settings = options.settings === undefined ? DEFAULT_SETTINGS : options.settings
  const app = Application.configure({
    basePath,
    env: { APP_ENV: 'testing', APP_KEY, APP_URL: 'http://localhost' },
  })
    .withConfig({
      app: defineConfig(() => ({
        name: 'translations',
        env: 'testing',
        debug: false,
        url: 'http://localhost',
        key: APP_KEY,
      })),
      ...(options.tenancyFile === undefined
        ? { tenancy: defineConfig(() => ({ enabled: tenancy, column: 'tenant_id' })) }
        : {}),
      ...(settings === null ? {} : { translations: defineConfig(() => settings) }),
      ...Object.fromEntries(
        Object.entries(options.config ?? {}).map(([name, value]) => [
          name,
          defineConfig(() => value as Record<string, unknown>),
        ]),
      ),
    })
    .withProviders([Provider, TestProvider, ...(options.providers ?? [])])
    .create()
  const logger = new MemoryLogger()
  const clock = new StepClock()
  const permissions =
    options.permissions === undefined ? new RolePermissions() : options.permissions
  app.container.value(LoggerToken, logger)
  app.container.value(ClockToken, clock)
  app.container.value(DatabaseConnectionToken, connection)
  if (permissions !== null) app.container.value(PermissionProviderToken, permissions)
  await app.boot()
  cleanups.push(async () => {
    await app.shutdown()
  })
  const call: TranslationsApp['call'] = (method, path, init = {}) => {
    const { actor: who = null, body, raw } = init
    const text = raw ?? (body === undefined ? undefined : JSON.stringify(body))
    const headers: Record<string, string> = {
      ...(text === undefined ? {} : { 'content-type': 'application/json' }),
      ...init.headers,
    }
    return app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers,
        ...(text === undefined ? {} : { body: text }),
      }),
      { testing: { withoutCsrf: true, ...(who === null ? {} : { actor: who }) } },
    )
  }
  return {
    app,
    logger,
    clock,
    connection,
    basePath,
    permissions,
    call,
    async json(method, path, init) {
      const response = await call(method, path, init)
      const text = await response.text()
      return {
        status: response.status,
        body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
        headers: response.headers,
      }
    },
    as(tenant, work) {
      return app.run(() =>
        tenant === undefined
          ? work(translations())
          : runWithTenant(tenant, () => work(translations())),
      )
    },
    async raw(statement) {
      const result = await runWithoutTenant('test inspection', () =>
        connection.run(unsafeRaw('test inspection', statement)),
      )
      return result.rows.map((row) => ({ ...row }))
    },
  }
}
