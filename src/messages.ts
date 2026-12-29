/**
 * The package's message catalog (RFC-0003: messages come from catalogs, never hard-coded).
 *
 * - `translations.screen.*`, `.column.*`, `.field.*`, `.filter.*`, `.tab.*`, `.link.*`: the labels
 *   of the admin screens. Registrations name these **keys**; the framework resolves them per request
 *   in the request's locale, so an app rewords or translates the screens in its own catalog (which
 *   always wins over a package's), or with this package's own overrides.
 * - `translations.problem.<code>.title` / `.hint`: the problem titles and fixes (the same texts as
 *   {@link PROBLEMS}, under keys an app can translate).
 * - `translations.issue.<code>`: the message of every validation issue code (the same texts as
 *   {@link ISSUE_MESSAGES}, with `:name` written as the catalog placeholder `{name}`).
 *
 * The provider registers {@link TRANSLATIONS_MESSAGES_EN} with `app.addMessages(…)`.
 *
 * @module
 */
import { defineMessages, type MessageCatalog } from '@strutvane/framework/core'
import { ISSUE_MESSAGES, PROBLEMS } from './errors.ts'

const SCREEN_TEXTS: Readonly<Record<string, string>> = {
  'translations.screen.title': 'Translations',
  'translations.screen.description':
    'Every UI string and its text in one language. Change a text through the API or an import.',
  'translations.screen.group': 'Settings',
  'translations.screen.missing_title': 'Missing translations',
  'translations.screen.missing_description':
    'Strings a language still shows in the source language.',
  'translations.column.key': 'Key',
  'translations.column.locale': 'Language',
  'translations.column.value': 'Text',
  'translations.column.origin': 'From',
  'translations.column.overridden': 'Changed',
  'translations.column.source': 'Source text',
  'translations.column.updated': 'Updated',
  'translations.field.source': 'Source text',
  'translations.field.code': 'Text in code',
  'translations.field.app': 'App-wide text',
  'translations.field.tenant': 'Team text',
  'translations.field.placeholders': 'Placeholders',
  'translations.filter.locale': 'Language',
  'translations.filter.key': 'Key starts with',
  'translations.filter.overridden': 'Changed only',
  'translations.tab.all': 'All',
  'translations.link.missing': 'Missing',
}

/**
 * The English texts, key → text.
 *
 * @example
 * TRANSLATIONS_MESSAGES['translations.screen.title'] // 'Translations'
 */
export const TRANSLATIONS_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  ...SCREEN_TEXTS,
  ...Object.fromEntries(
    Object.entries(PROBLEMS).flatMap(([code, problem]) => [
      [`translations.problem.${code}.title`, problem.title],
      [`translations.problem.${code}.hint`, problem.hint],
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(ISSUE_MESSAGES).map(([code, message]) => [
      `translations.issue.${code}`,
      message.replace(/:([a-z]+)/g, '{$1}'),
    ]),
  ),
})

/**
 * The catalog in the framework's form, for `app.addMessages(TRANSLATIONS_MESSAGES_EN)` (the
 * provider does this). Package catalogs only fill keys the app doesn't define.
 *
 * @example
 * app.addMessages(TRANSLATIONS_MESSAGES_EN)
 */
export const TRANSLATIONS_MESSAGES_EN: MessageCatalog = defineMessages('en', {
  ...TRANSLATIONS_MESSAGES,
})
