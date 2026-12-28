/**
 * Response helpers: every admin answer is `no-store` with defensive headers, problems follow
 * RFC 9457 with the package's stable codes and, for validation, every issue. The bundle has its
 * own caching headers (RFC §7.4).
 *
 * @module
 */
import { PROBLEMS, type TranslationsError, type TranslationsErrorCode } from '../errors.ts'

/** Headers on every answer. */
export const BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
})

/**
 * The bundle's caching headers: a browser keeps it but asks every time (`no-cache` + ETag), never a
 * shared cache (`private`: a tenant's or a signed-in reader's bundle must not reach another), and
 * caches key it on what the answer depends on.
 */
export const BUNDLE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  ...BASE_HEADERS,
  'cache-control': 'private, no-cache',
  vary: 'Accept-Language, Cookie, Authorization',
})

/**
 * A JSON answer (`application/problem+json` for errors); `null` is an empty 204.
 *
 * @example
 * json(200, { data: [] })
 */
export function json(status: number, value: unknown): Response {
  if (status === 204) return new Response(null, { status, headers: { ...BASE_HEADERS } })
  const type = status >= 400 ? 'application/problem+json' : 'application/json; charset=utf-8'
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...BASE_HEADERS, 'content-type': type },
  })
}

/**
 * The bundle answer: `304` when `If-None-Match` names its ETag, else `200` with the body.
 *
 * @example
 * bundleResponse(bundle, ctx.request.headers.get('if-none-match'))
 */
export function bundleResponse(
  bundle: { readonly etag: string; readonly body: string },
  ifNoneMatch: string | null,
): Response {
  const headers = { ...BUNDLE_HEADERS, etag: bundle.etag }
  if (ifNoneMatch !== null && matchesEtag(ifNoneMatch, bundle.etag))
    return new Response(null, { status: 304, headers })
  return new Response(bundle.body, {
    status: 200,
    headers: { ...headers, 'content-type': 'application/json; charset=utf-8' },
  })
}

/**
 * Does an `If-None-Match` header name `etag` (or `*`)? Weak validators compare by their opaque
 * part (RFC 9110 §13.1.2 uses the weak comparison for `If-None-Match`).
 *
 * @example
 * matchesEtag('W/"abc", "def"', '"abc"') // true
 */
export function matchesEtag(header: string, etag: string): boolean {
  if (header.length > 2_000) return false
  return header
    .split(',')
    .map((item) => item.trim().replace(/^W\//, ''))
    .some((item) => item === '*' || item === etag)
}

/**
 * An RFC 9457 problem for a code (fixed title and hint).
 *
 * @example
 * problem('translations_not_found')
 */
export function problem(code: TranslationsErrorCode): Response {
  const known = PROBLEMS[code]
  return json(known.status, {
    type: 'about:blank',
    title: known.title,
    status: known.status,
    code,
    hint: known.hint,
  })
}

/**
 * The problem for a thrown {@link TranslationsError}: its own message, hint and issues
 * (`fieldErrors` too, keyed by field, for form libraries).
 *
 * @example
 * problemFrom(new TranslationsError('translations_not_found'))
 */
export function problemFrom(error: TranslationsError): Response {
  const fieldErrors = Object.create(null) as Record<string, string[]>
  for (const item of error.issues) {
    const list = fieldErrors[item.field] ?? []
    list.push(item.message)
    fieldErrors[item.field] = list
  }
  return json(error.status, {
    type: 'about:blank',
    title: PROBLEMS[error.code].title,
    status: error.status,
    code: error.code,
    detail: error.message,
    hint: error.hint,
    ...(error.issues.length === 0 ? {} : { issues: error.issues, fieldErrors }),
  })
}
