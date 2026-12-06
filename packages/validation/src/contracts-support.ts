import { readBoundedRequestBody, readBoundedRequestText } from '@holo-js/kernel/request-body'
import {
  type FieldBuilderInput,
  type FieldDefinition,
  type FieldKind,
  FIELD_KINDS,
  type NormalizedSchemaShape,
  type SchemaInputShape,
  type StandardSchemaV1Issue,
  type SupportedRuleFamily,
  type ValidationField,
  type ValidationFieldBuilderLike,
  ValidationContractError,
  type WebFileLike,
  type FieldRule,
} from './contracts-types'
import { UNSAFE_PATH_SEGMENTS, buildErrorTree, createErrorBag, createObjectContainer, hasOwnContainerValue, isPlainObject } from './error-bag'

import { formatFieldPath } from './field-path'

export { buildErrorTree, createErrorBag, isPlainObject }

export function isSafeRecordInput(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return (prototype === null || prototype === Object.prototype)
    && Object.keys(value).every(key => !key.split('.').some(segment => UNSAFE_PATH_SEGMENTS.has(segment.trim())))
}

const repeatedFormValues = new WeakSet<unknown[]>()


const MAX_INPUT_VARIABLES = 1_000
const MAX_UPLOADED_FILES = 1_000
const MAX_INPUT_NESTING_LEVEL = 64
const TOO_DEEP = 'The request contains a field nested too deeply.'

export class MalformedInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MalformedInputError'
  }
}

const INVALID_FIELD_NAME = 'The request contains an invalid field name.'
const INVALID_LIST_INDEX = 'The request contains an invalid list index.'

type ArrayIndexes = Map<unknown[], Set<number>>

export function isFieldDefinition(value: unknown): value is FieldDefinition {
  return isPlainObject(value)
    && typeof value.kind === 'string'
    && FIELD_KINDS.includes(value.kind as FieldKind)
    && Array.isArray(value.rules)
}

export function isValidationField(value: unknown): value is ValidationField {
  return isPlainObject(value)
    && value.kind === 'field'
    && isFieldDefinition(value.definition)
}

function isValidationFieldBuilderLike(value: unknown): value is ValidationFieldBuilderLike<unknown> {
  return isPlainObject(value)
    && 'field' in value
    && isValidationField(value.field)
}

export { isValidationFieldBuilderLike }

function isBlobLike(value: unknown): value is Blob {
  return typeof Blob !== 'undefined' && value instanceof Blob
}

export function isWebFileLike(value: unknown): value is WebFileLike {
  return isBlobLike(value)
    || (
      !!value
      && typeof value === 'object'
      && ('name' in value || 'size' in value || /* v8 ignore next */ 'type' in value)
    )
}

function normalizeMessage(message: string | undefined): string | undefined {
  if (typeof message === 'undefined') {
    return undefined
  }

  const normalized = message.trim()
  if (!normalized) {
    throw new ValidationContractError('Custom error messages must not be empty.')
  }

  return normalized
}

export function normalizeRule(name: SupportedRuleFamily, args: readonly unknown[] = [], message?: string): FieldRule {
  const normalizedMessage = normalizeMessage(message)
  return Object.freeze({
    name,
    args: Object.freeze([...args]),
    ...(normalizedMessage ? { message: normalizedMessage } : {}),
  })
}

export function cloneDefinition(definition: FieldDefinition, rule: FieldRule): FieldDefinition {
  return Object.freeze({
    ...definition,
    rules: Object.freeze([...definition.rules, rule]),
  })
}

export function markDefinitionSensitive(definition: FieldDefinition): FieldDefinition {
  return Object.freeze({
    ...definition,
    sensitive: true as const,
  })
}

export function assertFiniteNumber(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new ValidationContractError(`${label} must be a finite number.`)
  }
}

export function assertDigitCount(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ValidationContractError(`${label} must be a nonnegative safe integer.`)
  }
}

export function assertNonEmptyArray<TValue>(value: readonly TValue[], label: string): void {
  if (value.length === 0) {
    throw new ValidationContractError(`${label} must contain at least one value.`)
  }
}

export function normalizeFieldBuilder<TOutput>(input: FieldBuilderInput<TOutput>): ValidationField<TOutput> {
  if (isValidationFieldBuilderLike(input)) {
    return input.field
  }

  if (isValidationField(input)) {
    return input
  }

  /* v8 ignore next */
  throw new ValidationContractError('Schema fields must be created through the validation field builder.')
}

export function normalizeSchemaShape<TShape extends SchemaInputShape>(shape: TShape, path = 'schema'): NormalizedSchemaShape<TShape> {
  if (!isPlainObject(shape)) {
    throw new ValidationContractError(`${path} must be a schema object.`)
  }

  const normalizedEntries = Object.entries(shape).map(([key, value]) => {
    if (!key.trim()) {
      throw new ValidationContractError(`${path} contains an empty field name.`)
    }

    if (isValidationFieldBuilderLike(value) || isValidationField(value)) {
      return [key, normalizeFieldBuilder(value)]
    }

    if (isPlainObject(value)) {
      return [key, normalizeSchemaShape(value as SchemaInputShape, `${path}.${key}`)]
    }

    throw new ValidationContractError(`${path}.${key} must be a field builder or nested schema object.`)
  })

  return Object.freeze(Object.fromEntries(normalizedEntries)) as NormalizedSchemaShape<TShape>
}

export function createField<TOutput>(kind: FieldKind, options: Pick<FieldDefinition, 'item' | 'sensitive' | 'alternatives' | 'typeMessage'> = {}): ValidationField<TOutput> {
  const { typeMessage, ...definitionOptions } = options
  const normalizedTypeMessage = normalizeMessage(typeMessage)
  return Object.freeze({
    kind: 'field' as const,
    definition: Object.freeze({
      kind,
      item: undefined,
      ...definitionOptions,
      ...(normalizedTypeMessage ? { typeMessage: normalizedTypeMessage } : {}),
      rules: Object.freeze([]),
    }),
  })
}

export function normalizeIssuePath(issue: { readonly path?: readonly unknown[] }): string {
  const segments = (issue.path ?? [])
    .map((segment) => {
      if (typeof segment === 'string' || typeof segment === 'number') {
        return String(segment)
      }

      if (isPlainObject(segment) && 'key' in segment) {
        const key = segment.key
        return typeof key === 'string' || typeof key === 'number' ? key : undefined
      }

      return undefined
    })
    .filter(segment => segment !== undefined)

  return formatFieldPath(segments)
}

export function issuesToFlat(issues: ReadonlyArray<StandardSchemaV1Issue>): Record<string, string[]> {
  const flat = Object.create(null) as Record<string, string[]>
  for (const issue of issues) {
    const path = normalizeIssuePath(issue) /* v8 ignore next */ || '_root'
    flat[path] ??= []
    flat[path].push(issue.message)
  }
  return flat
}

function pathToken(segment: string): string | number | '' {
  if (segment === '') {
    return ''
  }

  if (/^\d+$/.test(segment)) {
    return Number(segment)
  }

  if (UNSAFE_PATH_SEGMENTS.has(segment)) {
    throw new MalformedInputError(INVALID_FIELD_NAME)
  }

  return segment
}

type InputPathToken = string | number | { readonly key: string }

export function parseInputPath(path: string): readonly InputPathToken[] {
  const tokens: InputPathToken[] = []
  let index = 0

  while (index < path.length) {
    const char = path[index]
    if (char === '.') {
      index += 1
      continue
    }

    if (tokens.length > MAX_INPUT_NESTING_LEVEL) {
      throw new MalformedInputError(TOO_DEEP)
    }

    if (char === '[') {
      if (path[index + 1] === '"') {
        const quoted = /^\["(?:[^"\\]|\\.)*"\]/.exec(path.slice(index))?.[0]
        if (!quoted) throw new MalformedInputError(INVALID_FIELD_NAME)
        let key: unknown
        try {
          key = JSON.parse(quoted.slice(1, -1))
        } catch {
          throw new MalformedInputError(INVALID_FIELD_NAME)
        }
        if (typeof key !== 'string' || key.split('.').some(segment => UNSAFE_PATH_SEGMENTS.has(segment.trim()))) {
          throw new MalformedInputError(INVALID_FIELD_NAME)
        }
        tokens.push({ key })
        index += quoted.length
        continue
      }
      const close = path.indexOf(']', index + 1)
      if (close === -1) {
        throw new MalformedInputError(INVALID_FIELD_NAME)
      }

      tokens.push(pathToken(path.slice(index + 1, close)))
      index = close + 1
      continue
    }

    if (char === ']') {
      throw new MalformedInputError(INVALID_FIELD_NAME)
    }

    let end = index + 1
    while (end < path.length && path[end] !== '.' && path[end] !== '[' && path[end] !== ']') {
      end += 1
    }

    tokens.push(pathToken(path.slice(index, end)))
    index = end
  }

  return tokens
}

type SlotKind = 'value' | 'appended' | 'indexed' | 'object'

const slotKinds = new WeakMap<object, SlotKind>()

function slotKindFor(next: InputPathToken | undefined): SlotKind {
  if (next === undefined) return 'value'
  if (typeof next === 'number') return 'indexed'
  return next === '' ? 'appended' : 'object'
}

function joinSlotKinds(established: SlotKind, requested: SlotKind, replaceValues: boolean): SlotKind {
  if (established === requested) {
    return established === 'value' && !replaceValues ? 'appended' : established
  }

  if (!replaceValues && ((established === 'value' && requested === 'appended') || (established === 'appended' && requested === 'value'))) {
    return 'appended'
  }

  throw new MalformedInputError(INVALID_FIELD_NAME)
}

function claimSlot(existing: unknown, requested: SlotKind, replaceValues: boolean): SlotKind {
  if (existing === undefined) return requested
  const established = typeof existing === 'object' && existing !== null
    ? slotKinds.get(existing) ?? 'value'
    : 'value'
  return joinSlotKinds(established, requested, replaceValues)
}

type Container = Record<string, unknown> | unknown[]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readSlot(container: Container, key: string | number): unknown {
  return Array.isArray(container) ? container[Number(key)] : container[String(key)]
}

function writeSlot(container: Container, key: string | number, value: unknown): void {
  if (Array.isArray(container)) {
    container[Number(key)] = value
    return
  }
  container[String(key)] = value
}

function appendedList(container: Container, key: string | number, existing: unknown): unknown[] {
  if (Array.isArray(existing)) return existing
  const list = existing === undefined ? [] : [existing]
  slotKinds.set(list, 'appended')
  if (existing !== undefined) repeatedFormValues.add(list)
  writeSlot(container, key, list)
  return list
}

function openContainer(container: Container, key: string | number, kind: SlotKind, existing: unknown): Container {
  if (kind === 'appended') return appendedList(container, key, existing)
  if (Array.isArray(existing) || isRecord(existing)) return existing
  const created: Container = kind === 'object' ? createObjectContainer() : []
  slotKinds.set(created, kind)
  writeSlot(container, key, created)
  return created
}

function recordArrayIndex(indexes: ArrayIndexes, array: unknown[], index: number): void {
  const recorded = indexes.get(array) ?? new Set<number>()
  recorded.add(index)
  indexes.set(array, recorded)
}

export function assignNestedValue(
  target: Record<string, unknown> | unknown[],
  path: string,
  value: unknown,
  indexes: ArrayIndexes = new Map(),
  indexLimit = Number.POSITIVE_INFINITY,
): void {
  const tokens = parseInputPath(path)
  if (tokens.length === 0) {
    return
  }

  let cursor: Container = target

  for (let index = 0; index < tokens.length; index += 1) {
    const rawToken = tokens[index]
    const token = typeof rawToken === 'object' ? rawToken.key : rawToken
    const next = tokens[index + 1]
    const last = index === tokens.length - 1
    const requested = slotKindFor(next)

    if (Array.isArray(cursor) && rawToken === '') {
      repeatedFormValues.delete(cursor)
      if (last) {
        cursor.push(value)
        return
      }

      const element: Container = requested === 'object' ? createObjectContainer() : []
      slotKinds.set(element, requested)
      cursor.push(element)
      cursor = element
      continue
    }

    let key: string | number
    if (Array.isArray(cursor)) {
      if (typeof token !== 'number') {
        throw new MalformedInputError(INVALID_FIELD_NAME)
      }

      if (token >= indexLimit) {
        throw new MalformedInputError(INVALID_LIST_INDEX)
      }

      recordArrayIndex(indexes, cursor, token)
      key = token
    } else {
      if (typeof token !== 'string') {
        throw new MalformedInputError(INVALID_FIELD_NAME)
      }

      key = token
    }

    const existing = hasOwnContainerValue(cursor, key) ? readSlot(cursor, key) : undefined
    const kind = claimSlot(existing, requested, Array.isArray(cursor))

    if (last) {
      if (kind === 'value') {
        writeSlot(cursor, key, value)
      } else {
        appendedList(cursor, key, existing).push(value)
      }
      return
    }

    cursor = openContainer(cursor, key, kind, existing)
  }
}

export function normalizeFormData(input: FormData | URLSearchParams): Record<string, unknown> {
  const output: Record<string, unknown> = {}
  const indexes: ArrayIndexes = new Map()
  let entryCount = 0
  let variableCount = 0
  let fileCount = 0
  for (const [, value] of input.entries()) {
    entryCount += 1
    if (isBlobLike(value)) {
      fileCount += 1
    } else {
      variableCount += 1
    }
    if (variableCount > MAX_INPUT_VARIABLES || fileCount > MAX_UPLOADED_FILES) {
      throw new MalformedInputError('The request contains too many input variables.')
    }
  }

  for (const [key, value] of input.entries()) {
    if (key.endsWith('[{}]') || key.endsWith('[[]]')) {
      if (value !== '') throw new MalformedInputError(INVALID_FIELD_NAME)
      assignNestedValue(output, key.slice(0, -4), key.endsWith('[[]]') ? [] : createObjectContainer(), indexes, entryCount)
    } else {
      assignNestedValue(output, key, value, indexes, entryCount)
    }
  }

  for (const recorded of indexes.values()) {
    for (const index of recorded) {
      if (index >= recorded.size) {
        throw new MalformedInputError(INVALID_LIST_INDEX)
      }
    }
  }

  return output
}

function parseJsonInput(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}

async function parseFormBody(input: Request): Promise<FormData> {
  if (input.bodyUsed) return input.formData()
  const bytes = await readBoundedRequestBody(input)
  try {
    return await new Response(bytes, { headers: input.headers }).formData()
  } catch {
    return new FormData()
  }
}

export async function normalizeRequestInput(input: Request): Promise<{ readonly source: string, readonly value: unknown }> {
  const method = input.method.toUpperCase()
  const contentType = input.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()

  if (method === 'GET' || method === 'HEAD') {
    return {
      source: 'search-params',
      value: normalizeFormData(new URL(input.url).searchParams),
    }
  }

  if (contentType === 'application/json') {
    return {
      source: 'request',
      value: parseJsonInput(await readBoundedRequestText(input)),
    }
  }

  if (contentType === 'multipart/form-data' || contentType === 'application/x-www-form-urlencoded') {
    return {
      source: 'form-data',
      value: normalizeFormData(await parseFormBody(input)),
    }
  }

  const text = await readBoundedRequestText(input)
  if (!text.trim()) {
    return {
      source: 'request',
      value: {},
    }
  }

  throw new ValidationContractError(`Unsupported request content type: ${contentType ?? /* v8 ignore next */ '(missing)'}.`)
}

function lastValue(value: unknown): unknown {
  return Array.isArray(value) && repeatedFormValues.has(value) ? value[value.length - 1] : value
}

function coerceBoolean(value: unknown): unknown {
  if (typeof value === 'boolean') {
    return value
  }

  if (typeof value !== 'string') {
    return value
  }

  const normalized = value.trim().toLowerCase()
  if (['1', 'true', 'on', 'yes'].includes(normalized)) {
    return true
  }

  if (['0', 'false', 'off', 'no'].includes(normalized)) {
    return false
  }

  return value
}

function coerceNumber(value: unknown): unknown {
  if (typeof value === 'number') {
    return value
  }

  if (typeof value !== 'string') {
    return value
  }

  const normalized = value.trim()
  if (!normalized) {
    return undefined
  }

  const parsed = Number(normalized)
  return Number.isFinite(parsed) ? parsed : value
}

function coerceDate(value: unknown): unknown {
  if (value instanceof Date) {
    return value
  }

  if (typeof value !== 'string') {
    return value
  }

  const normalized = value.trim()
  if (!normalized) {
    return undefined
  }

  const parsed = new Date(normalized)
  return Number.isNaN(parsed.getTime()) ? value : parsed
}

export function declaredListLimit(definition: FieldDefinition): number | undefined {
  let limit: number | undefined
  for (const rule of definition.rules) {
    if (rule.name === 'transform') break
    const value = rule.args[0]
    if ((rule.name === 'max' || rule.name === 'size') && typeof value === 'number' && (limit === undefined || value < limit)) {
      limit = value
    }
  }
  return limit
}

export function coerceFieldValue(definition: FieldDefinition, value: unknown): unknown {
  if (definition.kind === 'union') return value

  if (definition.kind === 'record') {
    const item = definition.item
    if (!isSafeRecordInput(value) || !isFieldDefinition(item)) return value
    const limit = declaredListLimit(definition)
    if (limit !== undefined && Object.keys(value).length > limit) return value
    return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, coerceFieldValue(item, member)]))
  }

  if (definition.kind === 'array') {
    if (value === undefined || (value === null && definition.rules.some(rule => rule.name === 'nullable'))) {
      return value
    }

    const rawItems = Array.isArray(value) ? value : [value]
    const limit = declaredListLimit(definition)
    if (!definition.item || (limit !== undefined && rawItems.length > limit)) {
      return rawItems
    }

    if (isFieldDefinition(definition.item)) {
      return rawItems.map(item => coerceFieldValue(definition.item as FieldDefinition, item))
    }

    return rawItems.map(item => coerceShapeInput(definition.item as NormalizedSchemaShape<SchemaInputShape>, item))
  }

  const normalizedValue = lastValue(value)

  if (definition.kind === 'file' && isWebFileLike(normalizedValue)) {
    const file = normalizedValue as WebFileLike
    if (file.size === 0 && (
      typeof file.name !== 'string'
      || file.name === ''
      || file.type === 'application/octet-stream'
    )) {
      return undefined
    }
  }

  if (normalizedValue === '' && definition.kind !== 'string') {
    return undefined
  }

  switch (definition.kind) {
    case 'boolean':
      return coerceBoolean(normalizedValue)
    case 'number':
      return coerceNumber(normalizedValue)
    case 'date':
      return coerceDate(normalizedValue)
    default:
      return normalizedValue
  }
}

export function coerceShapeInput(shape: SchemaInputShape, value: unknown): Record<string, unknown> {
  const input = isPlainObject(value) ? value : {}
  const output: Record<string, unknown> = {}

  for (const [key, fieldValue] of Object.entries(shape)) {
    const raw = input[key]
    if (isValidationFieldBuilderLike(fieldValue) || isValidationField(fieldValue)) {
      output[key] = coerceFieldValue(normalizeFieldBuilder(fieldValue).definition, raw)
      continue
    }

    output[key] = coerceShapeInput(fieldValue as SchemaInputShape, raw)
  }

  return output
}

export function parseByteSize(value: number | string): number {
  if (typeof value === 'number') {
    assertFiniteNumber(value, 'maxSize')
    return value
  }

  const match = value.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)(kb|mb|gb)$/)
  if (!match) {
    throw new ValidationContractError(`Unsupported size string "${value}". Use formats like "2mb".`)
  }

  const amount = Number(match[1])
  const unit = match[2]
  const multiplier = unit === 'kb' ? 1024 : unit === 'mb' ? 1024 ** 2 : 1024 ** 3
  return Math.floor(amount * multiplier)
}

export function normalizeDateRuleValue(value: Date | string, label: string): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new ValidationContractError(`${label} must be a valid Date.`)
    }

    return value.toISOString()
  }

  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationContractError(`${label} must be a valid date value.`)
  }

  return parsed.toISOString()
}

export function appendIssues(
  target: Record<string, string[]>,
  issues: readonly { readonly message?: string; readonly path?: readonly unknown[] }[],
): void {
  for (const issue of issues) {
    const path = normalizeIssuePath(issue) /* v8 ignore next */ || '_root'
    target[path] ??= []
    target[path].push(issue.message ?? /* v8 ignore next */ 'Validation failed.')
  }
}
