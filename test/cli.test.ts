/**
 * `node strut` finds the `translations:*` commands (package.json `strutvane.commands`, #13): the
 * framework's own CLI lists and parses them from an app's `node_modules`, every command the
 * README, the code and the schedule name resolves, and each one boots the app and runs the
 * command the provider registered.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Application } from '@strutvane/framework'
import { BUILTIN_COMMANDS, type CommandContext, runCli } from '@strutvane/framework/console'
import { describe, expect, it } from 'vitest'
import cliDefault, { translationsCliCommands } from '../src/cli.ts'
import { APP_KEY, tempDir, translationsApp } from './helpers/app.ts'

const REPO = new URL('..', import.meta.url)
const PACKAGE_JSON = readFileSync(new URL('package.json', REPO), 'utf8')
const PREFIX = 'translations:'

function read(path: string): string {
  return readFileSync(new URL(path, REPO), 'utf8')
}

/** The `strutvane.commands` path package.json declares. */
function declaredCommands(): string {
  const manifest = JSON.parse(PACKAGE_JSON) as { strutvane?: { commands?: unknown } }
  const path = manifest.strutvane?.commands
  if (typeof path !== 'string') throw new Error('package.json declares no strutvane.commands')
  return path
}

/** Every `node strut translations:…` the README and the source tell people to run or schedule. */
function documented(): Set<string> {
  const names = new Set<string>()
  const sources = readdirSync(new URL('src', REPO), { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .map((file) => read(`src/${file.replaceAll('\\', '/')}`))
  for (const text of [read('README.md'), ...sources])
    for (const match of text.matchAll(
      /(?:node strut |schedule\.command\(')(translations:[a-z][a-z0-9:-]*[a-z0-9])/g,
    ))
      names.add(String(match[1]))
  return names
}

/** Every command the provider schedules, recorded from a booted app's schedule callbacks. */
async function scheduled(): Promise<Set<string>> {
  const t = await translationsApp()
  const names = new Set<string>()
  const chain: Record<string, () => unknown> = {}
  for (const method of ['everyMinute', 'onOneServer', 'withoutOverlapping', 'daily', 'hourly'])
    chain[method] = () => chain
  const schedule = {
    command(name: string) {
      names.add(name)
      return chain
    },
  }
  for (const definition of t.app.schedules) definition(schedule as never, {} as never)
  return names
}

/**
 * An app with this package installed: the real package.json, and at its declared commands path a
 * module that re-exports `src/cli.ts` (the build of that file is what ships there).
 */
function appWithPackage(): string {
  const root = tempDir('translations-cli-')
  writeFileSync(join(root, 'strutvane.config.ts'), 'export default {}\n')
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'clinic',
      private: true,
      dependencies: { '@strutvane/translations': '0.1.1' },
    }),
  )
  const installed = join(root, 'node_modules', '@strutvane', 'translations')
  const entry = join(installed, declaredCommands())
  mkdirSync(dirname(entry), { recursive: true })
  writeFileSync(join(installed, 'package.json'), PACKAGE_JSON)
  writeFileSync(
    entry,
    `export { default } from ${JSON.stringify(new URL('src/cli.ts', REPO).href)}\n`,
  )
  return root
}

async function cli(
  root: string,
  argv: readonly string[],
  builtins = BUILTIN_COMMANDS,
): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  const code = await runCli({
    argv,
    cwd: root,
    builtins,
    streams: { stdout: (text) => (out += text), stderr: (text) => (err += text) },
  })
  return { code, out, err }
}

function context(root: string): { ctx: CommandContext; lines: string[] } {
  const lines: string[] = []
  const ctx = {
    args: {},
    flags: {},
    requireProject: () => ({ root, packageJson: {} }),
    out: {
      json: false,
      line: () => undefined,
      info: (line: string) => lines.push(line),
      warn: (line: string) => lines.push(line),
      success: (line: string) => lines.push(line),
      table: () => undefined,
    },
  }
  return { ctx: ctx as unknown as CommandContext, lines }
}

describe('node strut translations:* (#13)', () => {
  it('schedules commands by name only: arguments go in the array, never in the name', () => {
    // schedule.command('translations:missing --locale=hi') would run a command named with the space.
    for (const text of [read('README.md'), read('src/provider.ts')])
      for (const match of text.matchAll(/schedule\.command\('([^']*)'/g))
        expect(String(match[1])).toMatch(/^[a-z][a-z0-9:-]*$/)
  })

  it('ships the CLI module where package.json says, built by tsdown', () => {
    expect(declaredCommands()).toBe('./dist/cli.mjs')
    expect(read('tsdown.config.ts')).toContain("cli: 'src/cli.ts'")
  })

  it('exports every command the README, the code and the schedule name, and the provider registers', async () => {
    const exported = new Set(cliDefault.map((command) => command.name))
    const wanted = new Set([...documented(), ...(await scheduled())])
    for (const name of ['table', 'import', 'export', 'missing'])
      expect(wanted.has(`translations:${name}`)).toBe(true)
    for (const name of wanted)
      expect({ name, exported: exported.has(name) }).toEqual({ name, exported: true })
    // Both lists come from the same factories: the CLI module exports exactly the provider's.
    const t = await translationsApp()
    const registered = t.app.commands.map((c) => c.name).filter((n) => n.startsWith(PREFIX))
    expect([...exported].sort()).toEqual(registered.sort())
  })

  it('is listed and parsed by the framework CLI from the app’s node_modules', async () => {
    const root = appWithPackage()
    const help = await cli(root, ['help'])
    expect(help.code).toBe(0)
    for (const command of cliDefault) expect(help.out).toContain(command.name)
    expect(help.err).not.toContain('@strutvane/translations')
    const table = await cli(root, ['translations:missing', '--help'])
    expect(table.code).toBe(0)
    expect(table.out).toContain('--locale')
  })

  it('runs the command the provider registered, in the booted app, and leaves an app it did not boot running', async () => {
    const t = await translationsApp()
    const missing = translationsCliCommands({ load: async () => t.app }).find(
      (command) => command.name === 'translations:missing',
    )
    const { ctx } = context(tempDir('translations-cli-run-'))
    const outcome = await missing?.run({ ...ctx, flags: { locale: 'fr' } })
    expect(outcome?.data).toMatchObject({ locale: 'fr' })
    expect(t.app.state).toBe('booted')
  })

  it('says to add the provider (exit 3) when it is missing, and shuts down the app it booted', async () => {
    const basePath = tempDir('translations-cli-bare-')
    mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
    const app = Application.configure({ basePath, env: { APP_ENV: 'testing', APP_KEY } }).create()
    const root = tempDir('translations-cli-project-')
    writeFileSync(join(root, 'strutvane.config.ts'), 'export default {}\n')
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'clinic', private: true }))
    const result = await cli(
      root,
      ['translations:missing', '--locale=fr'],
      [...BUILTIN_COMMANDS, ...translationsCliCommands({ load: async () => app })],
    )
    expect(result.code).toBe(3)
    expect(result.err).toContain('Add TranslationsServiceProvider')
    expect(result.err).not.toMatch(/Unknown command|report the bug/)
    expect(app.state).toBe('stopped')
  })
})
