/**
 * `translations()`: the current app's {@link TranslationService}, for app code.
 *
 * @module
 */
import { app } from '@strutvane/framework'
import { TranslationsError } from './errors.ts'
import type { TranslationService } from './service.ts'
import { TranslationServiceToken } from './tokens.ts'

/**
 * The translation service of the running app.
 *
 * @throws TranslationsError `translations_not_installed` when `TranslationsServiceProvider` isn't
 * listed in `bootstrap/providers.ts`
 * @example
 * await translations().t('invoices.created', { number: 'F-12' }, { locale: 'fr' })
 */
export function translations(): TranslationService {
  const container = app().container
  if (!container.has(TranslationServiceToken))
    throw new TranslationsError('translations_not_installed')
  return container.make(TranslationServiceToken)
}
