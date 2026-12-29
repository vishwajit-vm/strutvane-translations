/**
 * The container token the provider binds, in its own module so `translations()` and the provider
 * can both use it without importing each other.
 *
 * @module
 */
import { type Token, token } from '@strutvane/framework/core'
import type { TranslationService } from './service.ts'

/**
 * The running app's translation service (bound when the provider registers).
 *
 * @example
 * await app.make(TranslationServiceToken).t('nav.home', {}, { locale: 'fr' })
 */
export const TranslationServiceToken: Token<TranslationService> = token<TranslationService>(
  'strutvane.translations.service',
)
