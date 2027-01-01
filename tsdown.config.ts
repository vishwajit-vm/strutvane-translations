import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    provider: 'src/provider.ts',
    installer: 'src/installer.ts',
    // The strutvane.commands module (package.json): node strut loads it to find the commands (#13).
    cli: 'src/cli.ts',
  },
  format: 'esm',
  platform: 'node',
  target: 'node24',
  dts: true,
  sourcemap: true,
  clean: true,
  // The framework is a peer: an app has exactly one copy (container tokens rely on it).
  deps: { neverBundle: [/^@strutvane\//] },
})
