/**
 * The admin screens, registered with the framework's screen registry and drawn by `@strutvane/ui`
 * from the JSON API. The package ships no UI code of its own.
 *
 * - `translations`: every key in one language (a tab per language), with its text and where the
 *   text comes from (team, app, code); the detail shows the source text, each layer and the
 *   placeholders a translation must keep.
 * - `translations.missing`: the keys a language still lacks.
 *
 * **Read-only** (RFC §11 gap 3): the framework's screen types have no actions yet, so texts are
 * changed through `PUT`/`DELETE` on the API, an import, or app code; the screens show the result.
 * `updatedAt` is `null` for keys nobody changed (the screen contract needs a time field, gap 7).
 *
 * **Who sees them:** `permission` is the view permission (the API checks it again on every
 * request), `audience: 'any'` (a team admin sees their team's texts, a platform admin the app's).
 *
 * @module
 */
import type {
  ScreenRegistration,
  ScreenText,
  TableTimelineScreen,
} from '@strutvane/framework/contracts'
import { MAX_PREFIX } from './http/query.ts'
import type { TranslationsSettings } from './settings.ts'
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from './strings.ts'

/** The package name screens are registered under. */
export const PACKAGE_NAME = '@strutvane/translations'

/** The strings screen's id. */
export const STRINGS_SCREEN_ID = 'translations'

/** The missing-keys screen's id. */
export const MISSING_SCREEN_ID = 'translations.missing'

/** The most language tabs a screen shows (the locale filter still lists every language). */
const MAX_TABS = 12

function t(key: string): ScreenText {
  return { key: `translations.${key}` }
}

/** A language's label: the key `translations.locale.<tag>` (an app may name it), else the tag. */
function localeLabel(locale: string): ScreenText {
  return { key: `translations.locale.${locale}`, fallback: locale }
}

const PAGE = { default: DEFAULT_PAGE_SIZE, max: MAX_PAGE_SIZE } as const

type ScreenSettings = Pick<TranslationsSettings, 'path' | 'locales' | 'fallbackLocale'>

function localeFilter(settings: ScreenSettings): TableTimelineScreen<ScreenText>['filters'] {
  return [
    {
      kind: 'enum',
      param: 'locale',
      label: t('filter.locale'),
      options: settings.locales.map((locale) => ({ value: locale, label: localeLabel(locale) })),
    },
  ]
}

function localeTabs(
  locales: readonly string[],
): NonNullable<TableTimelineScreen<ScreenText>['tabs']> {
  return locales.slice(0, MAX_TABS).map((locale) => ({
    id: locale.toLowerCase(),
    label: localeLabel(locale),
    filters: { locale },
  }))
}

const DETAIL_FIELDS: NonNullable<TableTimelineScreen<ScreenText>['detail']>['fields'] = [
  { key: 'key', label: t('column.key'), format: 'id' },
  { key: 'locale', label: t('column.locale'), format: 'badge' },
  { key: 'value', label: t('column.value'), format: 'text' },
  { key: 'origin', label: t('column.origin'), format: 'badge' },
  { key: 'source', label: t('field.source'), format: 'text' },
  { key: 'code', label: t('field.code'), format: 'text' },
  { key: 'app', label: t('field.app'), format: 'text' },
  { key: 'tenant', label: t('field.tenant'), format: 'text' },
  { key: 'placeholders', label: t('field.placeholders'), format: 'json' },
  { key: 'updatedAt', label: t('column.updated'), format: 'datetime' },
]

/**
 * The strings screen.
 *
 * @example
 * stringsScreen({ path: '/api/_translations', locales: ['en', 'fr'], fallbackLocale: 'en' }).list.endpoint
 */
export function stringsScreen(settings: ScreenSettings): TableTimelineScreen<ScreenText> {
  return {
    id: STRINGS_SCREEN_ID,
    type: 'table-timeline',
    typeVersion: 1,
    path: '/translations',
    title: t('screen.title'),
    description: t('screen.description'),
    nav: { group: t('screen.group'), icon: 'languages', order: 45 },
    list: {
      endpoint: `${settings.path}/strings`,
      cursorParam: 'cursor',
      limitParam: 'limit',
      pageSize: PAGE,
      order: 'oldest-first',
    },
    rowKey: 'ref',
    timeField: 'updatedAt',
    columns: [
      { key: 'key', label: t('column.key'), format: 'id' },
      { key: 'locale', label: t('column.locale'), format: 'badge' },
      { key: 'value', label: t('column.value'), format: 'text' },
      { key: 'origin', label: t('column.origin'), format: 'badge' },
      { key: 'updatedAt', label: t('column.updated'), format: 'datetime' },
    ],
    filters: [
      ...(localeFilter(settings) ?? []),
      { kind: 'text', param: 'q', label: t('filter.key'), maxLength: MAX_PREFIX },
    ],
    tabs: localeTabs(settings.locales),
    detail: { endpoint: `${settings.path}/strings/{ref}`, fields: DETAIL_FIELDS },
    links: [
      {
        from: 'row',
        label: t('link.missing'),
        screen: MISSING_SCREEN_ID,
        filters: { locale: '{locale}' },
      },
    ],
  }
}

/**
 * The missing-keys screen.
 *
 * @example
 * missingScreen(settings).list.endpoint // '/api/_translations/missing'
 */
export function missingScreen(settings: ScreenSettings): TableTimelineScreen<ScreenText> {
  const targets = settings.locales.filter((locale) => locale !== settings.fallbackLocale)
  return {
    id: MISSING_SCREEN_ID,
    type: 'table-timeline',
    typeVersion: 1,
    path: '/translations/missing',
    title: t('screen.missing_title'),
    description: t('screen.missing_description'),
    nav: { group: t('screen.group'), icon: 'languages', order: 46 },
    list: {
      endpoint: `${settings.path}/missing`,
      cursorParam: 'cursor',
      limitParam: 'limit',
      pageSize: PAGE,
      order: 'oldest-first',
    },
    rowKey: 'ref',
    timeField: 'updatedAt',
    columns: [
      { key: 'key', label: t('column.key'), format: 'id' },
      { key: 'locale', label: t('column.locale'), format: 'badge' },
      { key: 'source', label: t('column.source'), format: 'text' },
    ],
    filters: localeFilter({
      ...settings,
      locales: targets.length > 0 ? targets : settings.locales,
    }),
    tabs: localeTabs(targets),
    detail: { endpoint: `${settings.path}/strings/{ref}`, fields: DETAIL_FIELDS },
  }
}

/**
 * The two registrations the provider adds.
 *
 * @example
 * for (const registration of screenRegistrations(settings)) registry.for(PACKAGE_NAME).add(registration)
 */
export function screenRegistrations(
  settings: ScreenSettings & Pick<TranslationsSettings, 'permissions'>,
): readonly ScreenRegistration[] {
  return [stringsScreen(settings), missingScreen(settings)].map((screen) => ({
    screen,
    permission: settings.permissions.view,
    audience: 'any',
  }))
}
