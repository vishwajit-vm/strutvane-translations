/**
 * The `translations:*` commands for `node strut` (package.json `strutvane.commands`).
 *
 * **Why this module exists (strutvane-translations#13).** `node strut` builds its command table
 * from the built-ins, each installed package's `strutvane.commands` module and the app's own
 * commands, before the app boots. It never sees the commands a provider adds with
 * `app.addCommand()` (providers only run when the app boots), so `translations:table`, `:import`,
 * `:export` and `:missing` answered "Unknown command": there was no supported way to write the
 * side-table migration of a translated model, although the boot warning tells people to run
 * `translations:table`.
 *
 * Each command here has the provider's name, help and flags (built by the same factories), so the
 * CLI can list and parse it. When it runs, it boots the app and runs the command the provider
 * registered: one implementation, with the app's services and settings. The app is always shut
 * down afterwards, also when the command fails.
 *
 * Failure scenarios:
 * - **The provider is not registered** (or not booted): a configuration error (exit 3) that says
 *   to add `TranslationsServiceProvider`, instead of "Unknown command" or a container error.
 * - **The boot or the command fails:** the error is passed on; the app is still shut down.
 *
 * @module
 */
import { type Application, loadApplication } from '@strutvane/framework'
import type { AnyCommand, CommandContext, CommandOutcome } from '@strutvane/framework/console'
import { CliError, EXIT } from '@strutvane/framework/console'
import { translationCommands } from './commands.ts'

/** How the commands get the app (tests pass a loader that returns an app they built). */
export interface TranslationsCliDeps {
  /** Import `<root>/bootstrap/app.ts` without booting it. Default: the framework's loader. */
  readonly load: (root: string) => Promise<Application>
}

const DEFAULT_DEPS: TranslationsCliDeps = { load: loadApplication }

/**
 * Stand-in for the definitions' runners. Never called: every `run` is replaced by one that
 * delegates to the booted app's own command.
 */
function notBooted(): never {
  throw new Error('The translations commands run inside a booted app: use node strut.')
}

/** Read through a function so TypeScript does not narrow the state across `await app.boot()`. */
const isBooted = (app: Application): boolean => app.state === 'booted'

/**
 * Run the command named `name` that the app's providers registered, in the booted app. Boots the
 * app unless it is already booted, and shuts down only an app it booted itself.
 *
 * @throws CliError `translations_provider_missing` (exit 3) when the provider didn't register it.
 */
async function runRegistered(
  app: Application,
  name: string,
  ctx: CommandContext,
): Promise<CommandOutcome | undefined> {
  const owned = !isBooted(app)
  try {
    if (owned) await app.boot()
    const command = app.commands.find((candidate) => candidate.name === name)
    if (command === undefined)
      throw new CliError('translations_provider_missing', {
        exitCode: EXIT.VALIDATION,
        params: {
          detail: `${name} needs the translations provider.\n  → Add TranslationsServiceProvider (from @strutvane/translations/provider) to bootstrap/providers.ts; node strut install:translations does it.`,
        },
      })
    return await command.run(ctx)
  } finally {
    if (owned && isBooted(app)) await app.shutdown()
  }
}

/**
 * The commands the CLI loads: the provider's `translations:*` commands, each booting the app to run.
 *
 * @example
 * // package.json: "strutvane": { "commands": "./dist/cli.mjs" }
 * export default translationsCliCommands()
 */
export function translationsCliCommands(
  deps: TranslationsCliDeps = DEFAULT_DEPS,
): readonly AnyCommand[] {
  // basePath is only read inside run(), which is replaced below.
  const definitions = translationCommands({
    basePath: '',
    settings: notBooted,
    service: notBooted,
    now: notBooted,
    run: notBooted,
    tenancy: notBooted,
  })
  return definitions.map(
    (definition): AnyCommand => ({
      ...definition,
      run: async (ctx: CommandContext) =>
        runRegistered(await deps.load(ctx.requireProject().root), definition.name, ctx),
    }),
  )
}

/** The commands `node strut` loads (its default export). */
const commands: readonly AnyCommand[] = translationsCliCommands()

export default commands
