/**
 * Fuzzing the parsers and validators (hub docs/13 §14): they never throw, agree with the
 * framework's own formatter, and nothing they accept carries a forbidden character or tag.
 */
import { formatMessage } from '@strutvane/framework/core'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { parseRef } from '../src/names.ts'
import { resolveSettings } from '../src/settings.ts'
import { checkMessage, checkText, hasForbiddenHtml, placeholdersOf } from '../src/validate.ts'

const RUNS = { numRuns: 400 }
const pieces = fc.constantFrom(
  '{',
  '}',
  ',',
  ' ',
  '#',
  'a',
  'b',
  'x',
  'plural',
  'one',
  'other',
  '=0',
  '<',
  '>',
  'b>',
  '/',
  '\u202E',
  '\u200D',
  'é',
  '\n',
)
const template = fc.array(pieces, { maxLength: 40 }).map((parts) => parts.join(''))

describe('fuzz', () => {
  it('placeholdersOf never throws and matches the formatter’s substitution', () => {
    fc.assert(
      fc.property(fc.oneof(template, fc.string({ maxLength: 200 })), (text) => {
        const names = placeholdersOf(text)
        const params = Object.fromEntries([...names].map((name) => [name, 1]))
        const result = formatMessage(text, params, 'en')
        for (const missing of result.missing) expect(names.has(missing)).toBe(true)
      }),
      RUNS,
    )
  })

  it('checkMessage never throws, and an accepted value is safe', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          template,
          fc.string({ maxLength: 300 }),
          fc.string({ unit: 'grapheme', maxLength: 50 }),
        ),
        fc.boolean(),
        (value, html) => {
          const result = checkMessage(html ? 'html.k' : 'ui.k', value, ['value'], {
            source: '{a} and {b}',
            max: 2000,
            html: ['html.'],
          })
          if ('value' in result) {
            expect(formatMessage(result.value, {}, 'en').malformed).toBe(false)
            expect(hasForbiddenHtml(result.value, html)).toBe(false)
            expect(/[\p{Cc}\p{Cf}]/u.test(result.value.replace(/[\t\n\u200C\u200D]/g, ''))).toBe(
              false,
            )
            expect([...placeholdersOf(result.value)].sort()).toEqual(['a', 'b'])
          }
        },
      ),
      RUNS,
    )
  })

  it('checkText never throws on any value', () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        const result = checkText(value, ['v'], 100)
        expect('value' in result || 'issues' in result).toBe(true)
      }),
      RUNS,
    )
  })

  it('parseRef and resolveSettings never throw anything but their own error', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (ref) => {
        const parsed = parseRef(ref)
        if (parsed !== undefined) expect(`${parsed.locale}~${parsed.key}`).toBe(ref)
      }),
      RUNS,
    )
    fc.assert(
      fc.property(fc.anything(), (input) => {
        try {
          resolveSettings({ models: input })
        } catch (error) {
          expect((error as { code?: unknown }).code).toBe('translations_invalid_config')
        }
      }),
      RUNS,
    )
  })
})
