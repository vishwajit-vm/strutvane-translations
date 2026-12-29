/**
 * The translations package's error codes, issue messages and its error class.
 *
 * Every problem the API answers with (RFC 9457, RFC-0003) carries a stable, lowercase `snake_case`
 * `code` and a hint that says how to fix it; a validation problem carries every issue at once (at
 * most {@link MAX_ISSUES}). Titles, hints and issue messages come from the fixed catalogs below:
 * they never echo request input, SQL or stack traces (an issue's `params` hold our own limits and
 * names, and placeholder names taken from the source string, never from the request).
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'

/**
 * The stable problem codes.
 *
 * @example
 * const code: TranslationsErrorCode = 'translations_not_found'
 */
export type TranslationsErrorCode =
  | 'translations_invalid_config'
  | 'translations_not_installed'
  | 'translations_not_translatable'
  | 'translations_invalid_query'
  | 'translations_validation_failed'
  | 'translations_unauthenticated'
  | 'translations_forbidden'
  | 'translations_tenant_required'
  | 'translations_not_found'
  | 'translations_unavailable'

/** One catalog entry: the HTTP status, the title and how to fix it. */
export interface TranslationsProblem {
  readonly status: number
  readonly title: string
  readonly hint: string
}

/**
 * The problem catalog.
 *
 * @example
 * PROBLEMS.translations_not_found.status // 404
 */
export const PROBLEMS: Readonly<Record<TranslationsErrorCode, TranslationsProblem>> = Object.freeze(
  {
    translations_invalid_config: {
      status: 500,
      title: 'Translations are misconfigured',
      hint: 'Fix the setting named in the message in config/translations.ts.',
    },
    translations_not_installed: {
      status: 500,
      title: 'Translations are not installed',
      hint: 'List TranslationsServiceProvider in bootstrap/providers.ts (node strut install:translations does it).',
    },
    translations_not_translatable: {
      status: 500,
      title: 'This model is not translatable',
      hint: 'List its table and fields under models in config/translations.ts and run node strut translations:table <table>, then node strut migrate.',
    },
    translations_invalid_query: {
      status: 400,
      title: 'Invalid query parameter',
      hint: 'Use only the documented parameters, each once, with the documented values.',
    },
    translations_validation_failed: {
      status: 422,
      title: 'The translations request is invalid',
      hint: 'Fix every issue listed in issues.',
    },
    translations_unauthenticated: {
      status: 401,
      title: 'Sign in to manage translations',
      hint: 'Send the request as a signed-in user.',
    },
    translations_forbidden: {
      status: 403,
      title: 'Not allowed',
      hint: 'Ask for translations.view / translations.update, or update on the record under its own policy.',
    },
    translations_tenant_required: {
      status: 403,
      title: 'This needs a team',
      hint: 'Send the request as a member of a team (tenant), or as a platform operator outside any team for app-wide strings.',
    },
    translations_not_found: {
      status: 404,
      title: 'Not found',
      hint: 'It does not exist, or you may not view it.',
    },
    translations_unavailable: {
      status: 503,
      title: 'Translations are not available',
      hint: 'Run node strut migrate to create the translation tables; the app log (module translations) has the details.',
    },
  },
)

/**
 * Issue codes and their messages (`:attribute` is the field's label; `:max`, `:names` are ours).
 *
 * @example
 * ISSUE_MESSAGES.too_long // 'The :attribute may have at most :max characters.'
 */
export const ISSUE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  required: 'The :attribute is required.',
  invalid_type: 'The :attribute has the wrong type.',
  unknown_key: 'This field is not accepted.',
  too_long: 'The :attribute may have at most :max characters.',
  too_many: 'At most :max items are accepted.',
  invalid_characters: 'The :attribute contains invisible or control characters.',
  malformed_message:
    'The :attribute is not a valid message: check the braces of every {placeholder} and plural.',
  placeholder_missing: 'The :attribute must keep the placeholders :names.',
  placeholder_unknown: 'The :attribute uses :count placeholder(s) the source text does not have.',
  html_not_allowed: 'The :attribute may not contain HTML.',
  invalid_locale: 'The :attribute is not a valid language tag (for example en or pt-BR).',
  locale_not_allowed: 'This language is not enabled in config/translations.ts.',
  source_locale: 'This is the source language: edit the record itself instead.',
  invalid_key: 'The :attribute must be a message key (letters, digits, dots, _ and -).',
  unknown_message: 'There is no message with this key.',
  unknown_field: 'This field is not translatable.',
  nothing_to_change: 'Give at least one field to change.',
  invalid_mode: 'The mode must be merge or replace.',
})

/** The most issues one problem carries. */
export const MAX_ISSUES = 20

/**
 * One issue with its message from the catalog.
 *
 * @example
 * issue(['value'], 'too_long', { max: 2000 }, 'value')
 */
export function issue(
  path: readonly (string | number)[],
  code: string,
  params: Readonly<Record<string, string | number>> = {},
  attribute = 'value',
): ValidationIssue {
  let message = ISSUE_MESSAGES[code] ?? 'The :attribute is invalid.'
  for (const [name, value] of Object.entries({ attribute, ...params }))
    message = message.replaceAll(`:${name}`, String(value))
  return {
    path: [...path],
    field: path.join('.'),
    code,
    ...(Object.keys(params).length === 0 ? {} : { params: { ...params } }),
    message,
  }
}

/**
 * An error the package raises on purpose: a code, a fixed message, a hint and, for validation,
 * the issues.
 *
 * @example
 * throw new TranslationsError('translations_validation_failed', { issues: [issue(['value'], 'required')] })
 */
export class TranslationsError extends Error {
  /** The stable, lowercase code. */
  readonly code: TranslationsErrorCode
  /** How to fix it. */
  readonly hint: string
  /** The HTTP status this error answers with. */
  readonly status: number
  /** For `translations_validation_failed`: every issue (at most {@link MAX_ISSUES}). */
  readonly issues: readonly ValidationIssue[]

  constructor(
    code: TranslationsErrorCode,
    options: {
      readonly message?: string
      readonly hint?: string
      readonly issues?: readonly ValidationIssue[]
    } = {},
  ) {
    const known = PROBLEMS[code]
    super(options.message ?? known.title)
    this.name = 'TranslationsError'
    this.code = code
    this.hint = options.hint ?? known.hint
    this.status = known.status
    this.issues = (options.issues ?? []).slice(0, MAX_ISSUES)
  }
}

/**
 * Is `value` a {@link TranslationsError}?
 *
 * @example
 * if (isTranslationsError(error)) return problemFrom(error)
 */
export function isTranslationsError(value: unknown): value is TranslationsError {
  return value instanceof TranslationsError
}

/**
 * A validation error for a list of issues.
 *
 * @example
 * throw invalid([issue(['messages'], 'too_many', { max: 5000 })])
 */
export function invalid(issues: readonly ValidationIssue[]): TranslationsError {
  return new TranslationsError('translations_validation_failed', { issues })
}

/**
 * Did the ORM refuse a statement because no tenant is active? Matched by name and code: the
 * framework 0.5.8 has two `TenantRequiredError` classes (RFC §11 gap 8).
 *
 * @example
 * if (isTenantRequired(error)) return problem('translations_tenant_required')
 */
export function isTenantRequired(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return error.name === 'TenantRequiredError' || code === 'tenant_required'
}

/**
 * Did the database refuse a duplicate? Matched by name and driver code so every engine counts.
 *
 * @example
 * if (isUniqueViolation(error)) return reread()
 */
export function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return (
    error.name === 'UniqueViolationError' ||
    code === 'unique_violation' ||
    code === '23505' ||
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    code === 'ER_DUP_ENTRY'
  )
}

/** Framework ORM errors that mean the database refused or failed a statement. */
const DATABASE_ERROR_NAMES: ReadonlySet<string> = new Set([
  'StatementCancelledError',
  'QueryAbortedError',
  'UniqueViolationError',
  'ReferenceViolationError',
  'ValueViolationError',
])

/** Socket and DNS failures a driver passes on when the server can't be reached. */
const NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'PROTOCOL_CONNECTION_LOST',
])

/**
 * Did the database or its driver fail (RFC §7.3: only these answer `503 translations_unavailable`;
 * every other error goes to the framework's own `500`)? Counted:
 *
 * - a table the app's schema snapshot doesn't have (the migration was not run): the ORM's
 *   `OrmUsageError` with code `unknown_table`;
 * - the framework's statement errors (cancelled, aborted, constraint violations);
 * - driver errors by code: a PostgreSQL SQLSTATE (five characters, `42P01`), SQLite
 *   (`SQLITE_*`, `ERR_SQLITE_*`), MySQL (`ER_*`), and connection failures (`ECONNREFUSED`, …).
 *
 * A bug in this package or the app (a `TypeError`, an ORM usage error) is not a database failure:
 * hiding it behind a 503 would make it look like an outage someone can wait out.
 *
 * @example
 * if (isDatabaseFailure(error)) return problem('translations_unavailable')
 */
/**
 * A SQLSTATE: five characters whose first two name a class the SQL standard or PostgreSQL defines
 * (`00`–`5x`, `F0`, `HV`, `P0`, `XX`), so a Node errno of the same length (`E2BIG`, `EPERM`) never
 * counts as a database failure.
 */
const SQLSTATE = /^(?:[0-5][0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}$/

export function isDatabaseFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  if (error.name === 'OrmUsageError') return code === 'unknown_table'
  if (DATABASE_ERROR_NAMES.has(error.name)) return true
  if (typeof code !== 'string') return false
  return (
    SQLSTATE.test(code) ||
    code.startsWith('SQLITE_') ||
    code.startsWith('ERR_SQLITE') ||
    code.startsWith('ER_') ||
    NETWORK_CODES.has(code)
  )
}

/**
 * An error's name for logs: never its message (a database message can quote data).
 *
 * @example
 * logger.warn('translations: a read failed', { error: errorName(error) })
 */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}
