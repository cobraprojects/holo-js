import type { ValidationErrorBag } from './contracts-types'
import { normalizeFieldPath, parseFieldPath } from './field-path'

// The error bag on its own, so browser code that only shows errors doesn't load the validator.

export const DEFAULT_VALIDATION_BAG = 'default'

export { UNSAFE_PATH_SEGMENTS } from './field-path'

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function createObjectContainer(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>
}

export function hasOwnContainerValue(container: Record<string, unknown> | unknown[], key: string | number): boolean {
  return Object.prototype.hasOwnProperty.call(container, key)
}

export function buildErrorTree(flattened: Record<string, readonly string[]>): Record<string, unknown> {
  const root = createObjectContainer()

  for (const [path, messages] of Object.entries(flattened)) {
    const segments = parseFieldPath(path)
    if (segments.length === 0) {
      continue
    }

    let cursor: Record<string, unknown> = root
    for (const [index, segment] of segments.entries()) {
      if (index === segments.length - 1) {
        cursor[String(segment)] = Object.freeze([...messages])
        continue
      }

      const existing = hasOwnContainerValue(cursor, String(segment)) ? cursor[String(segment)] : undefined
      if (!isPlainObject(existing)) {
        cursor[String(segment)] = createObjectContainer()
      }

      cursor = cursor[String(segment)] as Record<string, unknown>
    }
  }

  return root
}

export function createErrorBag<TShape>(
  flattened: Record<string, readonly string[]> = {},
): ValidationErrorBag<TShape> {
  const normalized = Object.freeze(Object.fromEntries(
    Object.entries(flattened).map(([key, messages]) => [normalizeFieldPath(key), Object.freeze([...messages])]),
  )) as Record<string, readonly string[]>
  const tree = buildErrorTree(normalized)

  return Object.freeze(Object.assign(tree, {
    has(path: string) {
      return Boolean(normalized[normalizeFieldPath(path)]?.length)
    },
    get(path: string) {
      return normalized[normalizeFieldPath(path)] ?? Object.freeze([])
    },
    first(path: string) {
      return normalized[normalizeFieldPath(path)]?.[0]
    },
    flatten() {
      return normalized
    },
    toJSON() {
      return normalized
    },
  })) as ValidationErrorBag<TShape>
}
