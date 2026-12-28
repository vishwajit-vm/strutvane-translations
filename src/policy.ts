/**
 * Record checks for model translations: the app's own policy for the record's model decides,
 * through the framework's `PolicyRegistry`, and every doubt denies (ADR-0008's spirit: only a
 * literal `true` allows). Reading a record's translations needs `view`; changing them, `update`.
 *
 * @module
 */
import type { AuthUser, PolicyRegistry } from '@strutvane/framework'

/**
 * May `user` do `ability` to `record` of the model named `modelName`? No policy, no such method,
 * an error or any answer but `true` denies.
 *
 * @example
 * await mayRecord(registry, 'Post', 'update', ctx.user, post)
 */
export async function mayRecord(
  registry: PolicyRegistry,
  modelName: string,
  ability: 'view' | 'update',
  user: AuthUser | null,
  record: object,
): Promise<boolean> {
  try {
    return (await registry.allows({ name: modelName }, ability, user, record)) === true
  } catch {
    return false
  }
}
