/**
 * The one edit the installer makes to `config/auth.ts` when the app has `@strutvane/auth`
 * (RFC-0039 §9, as RFC-0034 §9): add `'translations'` to the role map's `wildcardExclude`, so no
 * `*` pattern (`'*'`, `'*.view'`, `'*.update'`) ever reaches `translations.view` or
 * `translations.update`. An app-wide override changes text for every team; it must be granted by
 * exact name, the pattern auth uses for `user.*`. The installer grants no role either permission.
 *
 * Adapted from `@strutvane/feature-flags`' `install/auth.ts` (add-ons never import each other);
 * the shared edit belongs in the framework's devkit (RFC-0034 §11 gap 8).
 *
 * The edit is **text-level and minimal** (one array item, following the list's layout), and:
 * - **reads code, not comments:** comments are blanked out before anything is matched (offsets
 *   kept), so a `wildcardExclude` in a comment is never edited, a name in a comment never counts
 *   as listed, and a comment after the last item stays where it is;
 * - **accepts both key spellings:** `wildcardExclude:` (the skeleton) and `"wildcardExclude":`
 *   (create-strutvane writes the file as JSON);
 * - **idempotent:** a file that already lists the resource is returned unchanged;
 * - **refused** (`undefined`, and the installer prints the manual step) on an unknown shape (no
 *   single flat `wildcardExclude` array), and when a role grants `'translations.*'`: auth refuses
 *   an action wildcard on an excluded resource at boot, so the edit would stop the app.
 *
 * Uninstall leaves the entry: removing an exclusion would widen what wildcard roles reach.
 *
 * @module
 */

/** The `wildcardExclude: [ … ]` array, key quoted or not: a flat list (no nested brackets). */
const EXCLUDE_ARRAY = /(?:\bwildcardExclude\b|(["'`])wildcardExclude\1)\s*:\s*\[([^[\]]*)\]/g

/**
 * The outcome of {@link excludeResource}: the edited (or unchanged) source, or why it was refused.
 *
 * @example
 * const result: ExcludeResult = { source: '…' }
 */
export type ExcludeResult =
  | { readonly source: string }
  | { readonly refused: 'unknown_shape' | 'action_wildcard' }

/**
 * `source` with `resource` in its `wildcardExclude` list (the same source when it is already
 * listed), or why the edit is refused (see the module docs).
 *
 * @example
 * excludeResource("wildcardExclude: ['user'],", 'translations') // { source: "wildcardExclude: ['user', 'translations']," }
 */
export function excludeResource(source: string, resource: string): ExcludeResult {
  const code = blankComments(source)
  if (code.includes(`'${resource}.*'`) || code.includes(`"${resource}.*"`))
    return { refused: 'action_wildcard' }
  const matches = [...code.matchAll(EXCLUDE_ARRAY)]
  const match = matches[0]
  if (matches.length !== 1 || match === undefined) return { refused: 'unknown_shape' }
  const body = match[2] ?? ''
  const listed = [...body.matchAll(/(['"`])([^'"`\n]*)\1/g)].map((item) => item[2])
  if (listed.includes(resource)) return { source }
  // Offsets into the original source: the body starts after `[` and ends before `]`.
  const end = (match.index ?? 0) + match[0].length - 1
  const start = end - body.length
  return { source: insertItem(source, code, start, end, `'${resource}'`) }
}

/**
 * Insert `item` as the last element of the list whose body is `[start, end)` in `source`, following
 * its layout. `code` is `source` with comments blanked: the last *code* character decides whether
 * a comma is needed, and the new item goes after anything else (a trailing comment included).
 */
function insertItem(
  source: string,
  code: string,
  start: number,
  end: number,
  item: string,
): string {
  const body = code.slice(start, end)
  const lastCode = lastNonSpace(code, start, end)
  const multiLine = source.slice(start, end).includes('\n')
  if (lastCode === -1) {
    if (!multiLine) return `${source.slice(0, start)}${item}${source.slice(end)}`
    const closing = /\n([ \t]*)$/.exec(source.slice(start, end))?.[1] ?? ''
    return `${source.slice(0, start)}\n${closing}  ${item},${source.slice(start)}`
  }
  const trailingComma = code[lastCode] === ','
  if (!multiLine) {
    // Inline: `'a'` → `'a', 'b'`; `'a',` → `'a', 'b',`.
    const at = trailingComma ? lastCode : lastCode + 1
    return `${source.slice(0, at)}, ${item}${source.slice(at)}`
  }
  const indent = /\n([ \t]*)\S/.exec(body)?.[1] ?? '  '
  // After the last non-space character of the original (a trailing comment stays with its item).
  const lastText = lastNonSpace(source, start, end)
  const comma = trailingComma ? '' : ','
  const withComma = trailingComma
    ? source
    : `${source.slice(0, lastCode + 1)}${comma}${source.slice(lastCode + 1)}`
  const shift = comma.length
  const at = lastText + 1 + shift
  return `${withComma.slice(0, at)}\n${indent}${item}${trailingComma ? ',' : ''}${withComma.slice(at)}`
}

function lastNonSpace(text: string, start: number, end: number): number {
  for (let i = end - 1; i >= start; i -= 1) if (!/\s/.test(text[i] ?? '')) return i
  return -1
}

/**
 * `source` with every comment replaced by spaces (newlines kept), so offsets stay the same.
 * Strings are kept as they are (a `//` inside a string is not a comment).
 */
function blankComments(source: string): string {
  let out = ''
  let i = 0
  while (i < source.length) {
    const char = source[i] ?? ''
    const next = source[i + 1] ?? ''
    if (char === '/' && next === '/') {
      const stop = source.indexOf('\n', i)
      const until = stop === -1 ? source.length : stop
      out += ' '.repeat(until - i)
      i = until
    } else if (char === '/' && next === '*') {
      const stop = source.indexOf('*/', i + 2)
      const until = stop === -1 ? source.length : stop + 2
      out += source.slice(i, until).replace(/[^\n]/g, ' ')
      i = until
    } else if (char === "'" || char === '"' || char === '`') {
      let j = i + 1
      while (j < source.length && source[j] !== char) j += source[j] === '\\' ? 2 : 1
      out += source.slice(i, j + 1)
      i = j + 1
    } else {
      out += char
      i += 1
    }
  }
  return out
}
