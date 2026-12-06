import { appendFieldPath, parseFieldPath } from '@holo-js/validation/internal/error-bag'

type SchemaFieldLike = {
  readonly kind: 'field'
  readonly definition: object
}

export function isPlainFormObject(value: unknown): value is Record<string, unknown> {
  return !!value
    && typeof value === 'object'
    && !Array.isArray(value)
    && !(value instanceof Date)
    && !(value instanceof Blob)
}

function isSchemaFieldLike(value: unknown): value is SchemaFieldLike {
  return !!value
    && typeof value === 'object'
    && (value as { kind?: unknown }).kind === 'field'
    && !!(value as { definition?: unknown }).definition
    && typeof (value as { definition?: unknown }).definition === 'object'
}

export function areFormValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime()
  if (left instanceof Blob || right instanceof Blob) return false

  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => areFormValuesEqual(value, right[index]))
  }

  if (isPlainFormObject(left) && isPlainFormObject(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    return leftKeys.length === rightKeys.length
      && leftKeys.every(key => key in right && areFormValuesEqual(left[key], right[key]))
  }

  return false
}

export function cloneFormValue<TValue>(value: TValue): TValue {
  if (Array.isArray(value)) return value.map(item => cloneFormValue(item)) as TValue
  if (value instanceof Date) return new Date(value.getTime()) as TValue
  if (isPlainFormObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, cloneFormValue(entry)]),
    ) as TValue
  }
  return value
}

export function isFormLeafValue(value: unknown): boolean {
  return Array.isArray(value)
    || value instanceof Date
    || value instanceof Blob
    || isSchemaFieldLike(value)
    || !isPlainFormObject(value)
}

export function normalizeFormObject<TData>(value: Partial<TData> | TData | undefined): TData {
  return (isPlainFormObject(value) ? cloneFormValue(value) : {}) as TData
}

export function mergeFormValues<TData>(base: TData, override: Partial<TData> | undefined): TData {
  if (!override || !isPlainFormObject(override)) return cloneFormValue(base)

  const output = cloneFormValue(base) as Record<string, unknown>
  for (const [key, value] of Object.entries(override)) {
    if (typeof value === 'undefined' && key in output) continue
    if (isPlainFormObject(value) && isPlainFormObject(output[key])) {
      output[key] = mergeFormValues(output[key] as Record<string, unknown>, value)
      continue
    }
    output[key] = cloneFormValue(value)
  }
  return output as TData
}

export function getFormValueAtPath(root: unknown, path: string): unknown {
  let parts: readonly (string | number)[]
  try {
    parts = parseFieldPath(path)
  } catch {
    return undefined
  }
  let cursor = root
  for (const part of parts) {
    if (!isPlainFormObject(cursor) && !Array.isArray(cursor)) return undefined
    if (!Object.hasOwn(cursor, part)) return undefined
    cursor = (cursor as Record<string, unknown>)[String(part)]
  }
  return cursor
}

export function setFormValueAtPath(root: Record<string, unknown>, path: string, value: unknown): void {
  let parts: readonly (string | number)[]
  try {
    parts = parseFieldPath(path)
  } catch {
    return
  }
  let cursor: Record<string, unknown> | unknown[] = root

  for (const [index, part] of parts.entries()) {
    const last = index === parts.length - 1
    const nextPart = parts[index + 1]
    if (nextPart === undefined && !last) return

    if (Array.isArray(cursor)) {
      const offset = Number(part)
      if (!Number.isInteger(offset) || offset < 0) return
      if (last) {
        cursor[offset] = value
        return
      }
      const existing = cursor[offset]
      if (!isPlainFormObject(existing) && !Array.isArray(existing)) cursor[offset] = typeof nextPart === 'number' ? [] : {}
      cursor = cursor[offset] as Record<string, unknown> | unknown[]
      continue
    }

    if (last) {
      cursor[String(part)] = value
      return
    }
    const existing = cursor[String(part)]
    if (!isPlainFormObject(existing) && !Array.isArray(existing)) cursor[String(part)] = typeof nextPart === 'number' ? [] : {}
    cursor = cursor[String(part)] as Record<string, unknown> | unknown[]
  }
}

export function flattenFormLeafPaths(value: unknown, prefix = ''): readonly string[] {
  if (isFormLeafValue(value)) return [prefix].filter(Boolean)
  return Object.entries(value as Record<string, unknown>).flatMap(([key, nested]) => {
    return flattenFormLeafPaths(nested, appendFieldPath(prefix, key))
  })
}

export function buildFormData(value: unknown, path = '', formData: FormData = new FormData()): FormData {
  if (typeof value === 'undefined') return formData
  if (value instanceof Date) {
    formData.append(path, value.toISOString())
    return formData
  }
  if (value instanceof Blob) {
    formData.append(path, value)
    return formData
  }
  if (Array.isArray(value)) {
    if (value.length === 0 && path) formData.append(`${path}[[]]`, '')
    for (const [index, item] of value.entries()) {
      buildFormData(item, `${path}[${isPlainFormObject(item) || Array.isArray(item) ? index : ''}]`, formData)
    }
    return formData
  }
  if (isPlainFormObject(value)) {
    const entries = Object.entries(value)
    if (entries.length === 0 && path) formData.append(`${path}[{}]`, '')
    for (const [key, nested] of entries) {
      const memberPath = /^[A-Za-z_$][\w$-]*$/.test(key)
        ? path ? `${path}.${key}` : key
        : `${path}[${JSON.stringify(key)}]`
      buildFormData(nested, memberPath, formData)
    }
    return formData
  }
  formData.append(path, String(value))
  return formData
}
