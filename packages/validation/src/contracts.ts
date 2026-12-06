import {
  type ArrayFieldBuilderInput,
  type FieldBuilderInput,
  type FieldRule,
  type InferArrayItemOutput,
  type InferFieldOutput,
  type InferSchemaData,
  type InferValidationSchemaData,
  type SchemaInputShape,
  type StandardSchemaV1,
  type StandardSchemaV1Props,
  type StandardSchemaV1Types,
  type ValidationField,
  type ValidationErrorBag,
  type ValidationResult,
  type ValidationSchema,
  type WebFileLike,
  ValidationContractError,
} from './contracts-types'
import {
  appendIssues,
  assignNestedValue,
  assertFiniteNumber,
  assertDigitCount,
  assertNonEmptyArray,
  buildErrorTree,
  cloneDefinition,
  coerceShapeInput,
  createErrorBag,
  createField,
  isFieldDefinition,
  isPlainObject,
  isValidationFieldBuilderLike,
  isValidationField,
  issuesToFlat,
  normalizeDateRuleValue,
  normalizeFieldBuilder,
  normalizeFormData,
  normalizeIssuePath,
  normalizeRequestInput,
  normalizeRule,
  normalizeSchemaShape,
  markDefinitionSensitive,
  parseByteSize,
  parseInputPath,
} from './contracts-support'
import { readHoloFieldErrors } from '@holo-js/kernel/field-errors'
import { DEFAULT_VALIDATION_BAG } from './error-bag'
import { createFieldStandardValidate, createSchemaStandardValidate, executionIssuesToStandardIssues, summarizeErrors, validateInternal } from './contracts-runtime'

import { makeCompiledFieldSchema, resolveCompiledSchema } from './contracts-compiler'
import { clearSensitiveInput, DONT_FLASH_FIELDS, stripSensitiveInput } from './sensitive-input'
import { setCurrentPasswordVerifier } from './current-password'

export * from './contracts-types'

export class ValidationFieldBuilder<TOutput> implements StandardSchemaV1<unknown, TOutput> {
  readonly field: ValidationField<TOutput>
  readonly '~standard': StandardSchemaV1Props<unknown, TOutput>

  constructor(field: ValidationField<TOutput>) {
    this.field = field
    this['~standard'] = {
      version: 1,
      vendor: 'holo-js',
      validate: createFieldStandardValidate<TOutput>(field.definition, node => makeCompiledFieldSchema(field.definition, node)),
      types: undefined as unknown as StandardSchemaV1Types<unknown, TOutput>,
    }
  }

  private clone<TNextOutput = TOutput>(rule?: FieldRule): ValidationFieldBuilder<TNextOutput> {
    const nextField = Object.freeze({
      ...this.field,
      definition: rule ? cloneDefinition(this.field.definition, rule) : /* v8 ignore next */ this.field.definition,
    }) as ValidationField<TNextOutput>

    return new ValidationFieldBuilder(nextField)
  }

  sensitive(): ValidationFieldBuilder<TOutput> {
    const nextField = Object.freeze({
      ...this.field,
      definition: markDefinitionSensitive(this.field.definition),
    }) as ValidationField<TOutput>

    return new ValidationFieldBuilder(nextField)
  }

  required(message?: string): ValidationFieldBuilder<Exclude<TOutput, undefined>> {
    return this.clone<Exclude<TOutput, undefined>>(normalizeRule('required', [], message))
  }

  optional(message?: string): ValidationFieldBuilder<TOutput | undefined> {
    return this.clone<TOutput | undefined>(normalizeRule('optional', [], message))
  }

  nullable(message?: string): ValidationFieldBuilder<TOutput | null> {
    return this.clone<TOutput | null>(normalizeRule('nullable', [], message))
  }

  default(value: Exclude<TOutput, undefined>, message?: string): ValidationFieldBuilder<Exclude<TOutput, undefined>> {
    return this.clone<Exclude<TOutput, undefined>>(normalizeRule('default', [value], message))
  }

  min(value: number, message?: string): ValidationFieldBuilder<TOutput> {
    assertFiniteNumber(value, 'min')
    return this.clone(normalizeRule('min', [value], message))
  }

  max(value: number | string, message?: string): ValidationFieldBuilder<TOutput> {
    if (typeof value === 'number') {
      assertFiniteNumber(value, 'max')
    }

    if (typeof value === 'string' && !value.trim()) {
      throw new ValidationContractError('max must not be an empty string.')
    }

    if (typeof value === 'string' && this.field.definition.kind !== 'file') {
      throw new ValidationContractError('max string limits are only supported for file fields.')
    }

    return this.clone(normalizeRule('max', [value], message))
  }

  size(value: number, message?: string): ValidationFieldBuilder<TOutput> {
    assertFiniteNumber(value, 'size')
    return this.clone(normalizeRule('size', [value], message))
  }

  digits(count: number, message?: string): ValidationFieldBuilder<TOutput> {
    return this.digitRule('digits', count, message)
  }

  minDigits(count: number, message?: string): ValidationFieldBuilder<TOutput> {
    return this.digitRule('minDigits', count, message)
  }

  maxDigits(count: number, message?: string): ValidationFieldBuilder<TOutput> {
    return this.digitRule('maxDigits', count, message)
  }

  private digitRule(name: 'digits' | 'minDigits' | 'maxDigits', count: number, message?: string): ValidationFieldBuilder<TOutput> {
    if (this.field.definition.kind !== 'number') {
      throw new ValidationContractError(`${name} is only supported for number fields.`)
    }
    assertDigitCount(count, name)
    return this.clone(normalizeRule(name, [count], message))
  }

  email(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('email', [], message))
  }

  url(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('url', [], message))
  }

  uuid(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('uuid', [], message))
  }

  integer(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('integer', [], message))
  }

  regex(value: RegExp, message?: string): ValidationFieldBuilder<TOutput> {
    if (!(value instanceof RegExp)) {
      throw new ValidationContractError('regex must be a RegExp instance.')
    }

    return this.clone(normalizeRule('regex', [value], message))
  }

  in<const TValue extends readonly TOutput[]>(values: TValue, message?: string): ValidationFieldBuilder<TValue[number]> {
    assertNonEmptyArray(values, 'in')
    return this.clone<TValue[number]>(normalizeRule('in', [...values], message))
  }

  confirmed(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('confirmed', [], message))
  }

  currentPassword(guard?: string, message?: string): ValidationFieldBuilder<TOutput> {
    if (this.field.definition.kind !== 'string') {
      throw new ValidationContractError('currentPassword is only supported for string fields.')
    }
    if (guard !== undefined && (typeof guard !== 'string' || !guard.trim())) {
      throw new ValidationContractError('currentPassword guard must be a non-empty string.')
    }
    return this.clone(normalizeRule('currentPassword', guard === undefined ? [] : [guard], message)).sensitive()
  }

  before(value: Date | string, message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('before', [normalizeDateRuleValue(value, 'before')], message))
  }

  after(value: Date | string, message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('after', [normalizeDateRuleValue(value, 'after')], message))
  }

  beforeOrEqual(value: Date | string, message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('beforeOrEqual', [normalizeDateRuleValue(value, 'beforeOrEqual')], message))
  }

  afterOrEqual(value: Date | string, message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('afterOrEqual', [normalizeDateRuleValue(value, 'afterOrEqual')], message))
  }

  today(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('today', [], message))
  }

  beforeToday(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('beforeToday', [], message))
  }

  todayOrBefore(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('todayOrBefore', [], message))
  }

  beforeOrToday(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('beforeOrToday', [], message))
  }

  afterToday(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('afterToday', [], message))
  }

  todayOrAfter(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('todayOrAfter', [], message))
  }

  afterOrToday(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('afterOrToday', [], message))
  }

  transform<TNextOutput>(transformer: (value: TOutput) => TNextOutput): ValidationFieldBuilder<TNextOutput> {
    if (typeof transformer !== 'function') {
      throw new ValidationContractError('transform must be a function.')
    }

    return this.clone<TNextOutput>(normalizeRule('transform', [transformer]))
  }

  custom(validator: (value: TOutput) => boolean | string, message?: string): ValidationFieldBuilder<TOutput> {
    if (typeof validator !== 'function') {
      throw new ValidationContractError('custom must be a function.')
    }

    return this.clone(normalizeRule('custom', [validator], message))
  }

  customAsync(validator: (value: TOutput) => Promise<boolean | string>, message?: string): ValidationFieldBuilder<TOutput> {
    if (typeof validator !== 'function') {
      throw new ValidationContractError('customAsync must be a function.')
    }

    return this.clone(normalizeRule('customAsync', [validator], message))
  }

  image(message?: string): ValidationFieldBuilder<TOutput> {
    return this.clone(normalizeRule('custom', ['image'], message))
  }

  imageAspectRatio(ratios: `${number}:${number}` | readonly `${number}:${number}`[], message?: string): ValidationFieldBuilder<TOutput> {
    if (this.field.definition.kind !== 'file') {
      throw new ValidationContractError('imageAspectRatio is only supported for file fields.')
    }
    const values = typeof ratios === 'string' ? [ratios] : ratios
    if (!Array.isArray(values)) {
      throw new ValidationContractError('imageAspectRatio must be a ratio or an array of ratios.')
    }
    assertNonEmptyArray(values, 'imageAspectRatio')
    const normalized = Array.from(values, (value: `${number}:${number}`) => {
      const parts = typeof value === 'string' ? value.split(':') : []
      const width = Number(parts[0])
      const height = Number(parts[1])
      const ratio = width / height
      if (parts.length !== 2 || !Number.isFinite(width) || !Number.isFinite(height)
        || width <= 0 || height <= 0 || !Number.isFinite(ratio) || ratio <= 0) {
        throw new ValidationContractError('imageAspectRatio must contain positive finite width:height ratios.')
      }
      return ratio
    })
    return this.clone(normalizeRule('custom', ['imageAspectRatio', ...normalized], message))
  }

  maxSize(value: number | `${number}${'kb' | 'mb' | 'gb'}`, message?: string): ValidationFieldBuilder<TOutput> {
    if (typeof value === 'number') {
      assertFiniteNumber(value, 'maxSize')
    } else if (!value.trim()) {
      throw new ValidationContractError('maxSize must not be empty.')
    }

    return this.clone(normalizeRule('max', [value], message))
  }
}

export function arrayField<TItemInput extends ArrayFieldBuilderInput>(
  item: TItemInput,
): ValidationFieldBuilder<InferArrayItemOutput<TItemInput>[]> {
  const normalized = isValidationFieldBuilderLike(item) || isValidationField(item)
    ? normalizeFieldBuilder(item)
    : normalizeSchemaShape(item as SchemaInputShape)

  const itemDefinition = isValidationField(normalized)
    ? normalized.definition
    : normalized

  return new ValidationFieldBuilder<InferArrayItemOutput<TItemInput>[]>(createField('array', { item: itemDefinition }))
}

export const field = Object.freeze({
  string(message?: string) {
    return new ValidationFieldBuilder<string>(createField('string', { typeMessage: message }))
  },
  password(message?: string) {
    return new ValidationFieldBuilder<string>(createField('string', { sensitive: true, typeMessage: message }))
  },
  number(message?: string) {
    return new ValidationFieldBuilder<number>(createField('number', { typeMessage: message }))
  },
  boolean(message?: string) {
    return new ValidationFieldBuilder<boolean>(createField('boolean', { typeMessage: message }))
  },
  date(message?: string) {
    return new ValidationFieldBuilder<Date>(createField('date', { typeMessage: message }))
  },
  file() {
    return new ValidationFieldBuilder<WebFileLike>(createField('file'))
  },
  array: arrayField,
  record<TValueInput extends FieldBuilderInput>(
    value: TValueInput,
  ): ValidationFieldBuilder<Record<string, InferFieldOutput<TValueInput>>> {
    return new ValidationFieldBuilder(createField('record', { item: normalizeFieldBuilder(value).definition }))
  },
  union<const TAlternatives extends readonly [FieldBuilderInput, FieldBuilderInput, ...FieldBuilderInput[]]>(
    alternatives: TAlternatives,
  ): ValidationFieldBuilder<InferFieldOutput<TAlternatives[number]>> {
    if (!Array.isArray(alternatives) || alternatives.length < 2) {
      throw new ValidationContractError('A union must contain at least two fields.')
    }

    const definitions = Object.freeze(Array.from(alternatives, alternative => normalizeFieldBuilder(alternative).definition))
    return new ValidationFieldBuilder(createField('union', { alternatives: definitions }))
  },
})

export function defineSchema<TShape extends SchemaInputShape>(
  shape: TShape,
): ValidationSchema<TShape> {
  const fields = normalizeSchemaShape(shape)

  return Object.freeze({
    kind: 'schema' as const,
    fields,
    '~standard': {
      version: 1 as const,
      vendor: 'holo-js',
      validate: createSchemaStandardValidate(fields, node => resolveCompiledSchema(fields, node)),
      types: undefined as unknown as StandardSchemaV1Types<unknown, InferSchemaData<TShape>>,
    },
  }) as ValidationSchema<TShape>
}

export const schema = defineSchema
export { createErrorBag }
export { DEFAULT_VALIDATION_BAG }

const validationMetadataSymbol: unique symbol = Symbol('holo.validation.metadata')
const validationValuesSymbol: unique symbol = Symbol('holo.validation.values')
let validationExceptionThrower: (<TData>(exception: ValidationException<TData>) => void) | undefined

export interface ValidationExceptionOptions {
  readonly bag?: string
}

export interface SerializedValidationException<TData = Record<string, unknown>> {
  readonly ok: false
  readonly status: number
  readonly valid: false
  readonly message: string
  readonly bag: string
  readonly values: Partial<TData>
  readonly errors: Record<string, readonly string[]>
  readonly retryAfterSeconds?: number
  readonly retryAt?: string
}

export type ValidationExceptionDigestPayload<TData = Record<string, unknown>> = {
  readonly ok: false
  readonly status: number
  readonly valid: false
  readonly message: string
  readonly bag: string
  readonly errors: Record<string, readonly string[]>
  readonly values?: Partial<TData>
  readonly retryAfterSeconds?: number
  readonly retryAt?: string
}

const VALIDATION_EXCEPTION_DIGEST_PREFIX = 'HOLO_VALIDATION;'

function isSerializedValidationExceptionPayload(value: unknown): value is SerializedValidationException {
  return isPlainObject(value)
    && value.ok === false
    && typeof value.status === 'number'
    && value.valid === false
    && typeof value.message === 'string'
    && typeof value.bag === 'string'
    && isPlainObject(value.values)
    && (value.retryAfterSeconds === undefined || typeof value.retryAfterSeconds === 'number')
    && (value.retryAt === undefined || typeof value.retryAt === 'string')
    && isPlainObject(value.errors)
    && Object.values(value.errors).every(messages => Array.isArray(messages) && messages.every(message => typeof message === 'string'))
}

export class ValidationException<TData = Record<string, unknown>> extends Error {
  readonly status = 422
  readonly bag: string
  readonly errors: ValidationErrorBag<TData>
  readonly digest: string
  [validationMetadataSymbol]: Pick<SerializedValidationException<TData>, 'retryAfterSeconds' | 'retryAt'>
  [validationValuesSymbol]: Partial<TData>

  constructor(
    messages: Record<string, readonly string[]>,
    options: ValidationExceptionOptions = {},
  ) {
    super(summarizeErrors(messages))
    this.name = 'ValidationException'
    this.bag = options.bag ?? DEFAULT_VALIDATION_BAG
    this[validationMetadataSymbol] = {}
    this[validationValuesSymbol] = {}
    this.errors = createErrorBag<TData>(messages)
    this.digest = createValidationExceptionDigest(this)
  }

  get values(): Partial<TData> {
    return this[validationValuesSymbol]
  }

  static withMessages<TData = Record<string, unknown>>(
    messages: Record<string, readonly string[]>,
    options: ValidationExceptionOptions = {},
  ): ValidationException<TData> {
    return new ValidationException<TData>(messages, options)
  }

  toJSON(): SerializedValidationException<TData> {
    return {
      ok: false,
      status: this.status,
      valid: false,
      message: this.message,
      bag: this.bag,
      values: serializeValidationValues(this.values),
      errors: this.errors.flatten(),
      ...this[validationMetadataSymbol],
    }
  }
}

function serializeValidationValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }

  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    return undefined
  }

  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return undefined
  }

  if (Array.isArray(value)) {
    const serialized: unknown[] = []
    for (const item of value) {
      const next = serializeValidationValue(item)
      if (typeof next !== 'undefined') {
        serialized.push(next)
      }
    }

    return serialized
  }

  if (!isSerializablePlainObject(value)) {
    return undefined
  }

  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    const next = serializeValidationValue(item)
    return typeof next === 'undefined' ? [] : [[key, next]]
  }))
}

function isSerializablePlainObject(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    return false
  }

  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function serializeValidationValues<TData>(values: Partial<TData>): Partial<TData> {
  const serialized = serializeValidationValue(values)
  return isSerializablePlainObject(serialized) ? serialized as Partial<TData> : {}
}

function createValidationExceptionDigest<TData>(
  exception: ValidationException<TData>,
): string {
  const payload: ValidationExceptionDigestPayload<TData> = {
    ok: false,
    status: exception.status,
    valid: false,
    message: exception.message,
    bag: exception.bag,
    errors: exception.errors.flatten(),
    ...exception[validationMetadataSymbol],
  }

  return `${VALIDATION_EXCEPTION_DIGEST_PREFIX}${encodeURIComponent(JSON.stringify(payload))}`
}

export function parseValidationExceptionDigest<TData = Record<string, unknown>>(
  value: unknown,
): ValidationExceptionDigestPayload<TData> | undefined {
  const digest = value
    && typeof value === 'object'
    && 'digest' in value
    && typeof (value as { readonly digest?: unknown }).digest === 'string'
    ? (value as { readonly digest: string }).digest
    : undefined

  if (!digest?.startsWith(VALIDATION_EXCEPTION_DIGEST_PREFIX)) {
    return undefined
  }

  try {
    const payload = JSON.parse(decodeURIComponent(digest.slice(VALIDATION_EXCEPTION_DIGEST_PREFIX.length))) as unknown
    if (!isPlainObject(payload)
      || payload.ok !== false
      || typeof payload.status !== 'number'
      || payload.valid !== false
      || typeof payload.message !== 'string'
      || typeof payload.bag !== 'string'
      || !isPlainObject(payload.errors)
      || !Object.values(payload.errors).every(messages => Array.isArray(messages) && messages.every(message => typeof message === 'string'))
    ) {
      return undefined
    }

    return {
      ok: false,
      status: payload.status,
      valid: false,
      message: payload.message,
      bag: payload.bag,
      errors: payload.errors as Record<string, readonly string[]>,
      ...(isPlainObject(payload.values) ? { values: payload.values as Partial<TData> } : {}),
      ...(typeof payload.retryAfterSeconds === 'number' ? { retryAfterSeconds: payload.retryAfterSeconds } : {}),
      ...(typeof payload.retryAt === 'string' ? { retryAt: payload.retryAt } : {}),
    }
  } catch {
    return undefined
  }
}

function setValidationExceptionValues<TData>(
  exception: ValidationException<TData>,
  values: Partial<TData>,
  schemaDefinition?: Pick<ValidationSchema, 'fields'>,
): ValidationException<TData> {
  exception[validationValuesSymbol] = stripSensitiveInput(values, schemaDefinition?.fields)
  return exception
}

function setValidationExceptionStatus<TData>(
  exception: ValidationException<TData>,
  status: number,
): ValidationException<TData> {
  Object.defineProperty(exception, 'status', {
    value: status,
    enumerable: true,
    configurable: true,
  })
  refreshValidationExceptionDigest(exception)
  return exception
}

function setValidationExceptionMetadata<TData>(
  exception: ValidationException<TData>,
  metadata: Pick<SerializedValidationException<TData>, 'retryAfterSeconds' | 'retryAt'>,
): ValidationException<TData> {
  exception[validationMetadataSymbol] = metadata
  refreshValidationExceptionDigest(exception)
  return exception
}

function refreshValidationExceptionDigest<TData>(
  exception: ValidationException<TData>,
): void {
  Object.defineProperty(exception, 'digest', {
    value: createValidationExceptionDigest(exception),
    enumerable: true,
    configurable: true,
  })
}

function setValidationExceptionThrower(
  thrower: (<TData>(exception: ValidationException<TData>) => void) | undefined,
): void {
  validationExceptionThrower = thrower
}

function throwValidationException<TData>(exception: ValidationException<TData>): never {
  validationExceptionThrower?.(exception)
  throw exception
}

export function isValidationException(value: unknown): value is ValidationException {
  return value instanceof ValidationException
}

function readCarrierMessage(candidate: Record<string, unknown>): unknown {
  try {
    return candidate.message
  } catch {
    return undefined
  }
}

function serializeFieldErrorCarrier(candidate: Record<string, unknown>): SerializedValidationException | undefined {
  const errors = readHoloFieldErrors(candidate)
  const message = errors && readCarrierMessage(candidate)
  if (!errors || typeof message !== 'string') return undefined
  return {
    ok: false,
    status: 422,
    valid: false,
    message,
    bag: DEFAULT_VALIDATION_BAG,
    values: {},
    errors,
  }
}

function serializeValidationException(value: unknown): SerializedValidationException | undefined {
  const pending = [value]
  const seen = new Set<unknown>()
  let digest: ValidationExceptionDigestPayload | undefined

  for (const candidate of pending) {
    try {
      if (!isPlainObject(candidate) || seen.has(candidate)) continue
      seen.add(candidate)

      if (isSerializedValidationExceptionPayload(candidate)) return candidate

      const fieldFailure = serializeFieldErrorCarrier(candidate)
      if (fieldFailure) return fieldFailure

      if (candidate.name === 'ValidationException' && typeof candidate.toJSON === 'function') {
        const payload: unknown = candidate.toJSON()
        if (isSerializedValidationExceptionPayload(payload)) return payload
      }

      digest ??= parseValidationExceptionDigest(candidate)

      pending.push(candidate.body, candidate.data, candidate.error, candidate.cause)
    } catch {
      continue
    }
  }

  return digest ? { ...digest, values: digest.values ?? {} } : undefined
}

export function isValidationSchema(value: unknown): value is ValidationSchema {
  return isPlainObject(value)
    && value.kind === 'schema'
    && isPlainObject(value.fields)
    && isPlainObject(value['~standard'])
    && typeof (value['~standard'] as Record<string, unknown>).validate === 'function'
}

export async function validate<TSchema extends ValidationSchema>(
  input: Request | FormData | URLSearchParams | Record<string, unknown>,
  schemaDefinition: TSchema,
  options: ValidationExceptionOptions = {},
): Promise<InferValidationSchemaData<TSchema>> {
  const result = await validateInternal(input, schemaDefinition)
  if (!result.valid) {
    throwValidationException(setValidationExceptionValues(
      ValidationException.withMessages(result.errors.flatten(), {
        bag: options.bag,
      }),
      result.values,
      schemaDefinition,
    ))
  }

  return result.data
}

export async function safeParse<TSchema extends ValidationSchema>(
  input: Request | FormData | URLSearchParams | Record<string, unknown>,
  schemaDefinition: TSchema,
): Promise<ValidationResult<InferValidationSchemaData<TSchema>>> {
  return validateInternal(input, schemaDefinition)
}

export async function parse<TSchema extends ValidationSchema>(
  input: Request | FormData | URLSearchParams | Record<string, unknown>,
  schemaDefinition: TSchema,
): Promise<InferValidationSchemaData<TSchema>> {
  const result = await validateInternal(input, schemaDefinition)
  if (!result.valid) {
    throw new ValidationContractError(summarizeErrors(result.errors.flatten()))
  }

  return result.data
}

export const validationInternals = {
  DONT_FLASH_FIELDS,
  setCurrentPasswordVerifier,
  serializeValidationException,
  appendIssues,
  assignNestedValue,
  clearSensitiveInput,
  buildErrorTree,
  coerceShapeInput,
  createField,
  isFieldDefinition,
  isPlainObject,
  isValidationField,
  normalizeFormData,
  normalizeIssuePath,
  normalizeRequestInput,
  normalizeSchemaShape,
  parseByteSize,
  parseInputPath,
  parseValidationExceptionDigest,
  resolveCompiledSchema,
  setValidationExceptionMetadata,
  setValidationExceptionStatus,
  setValidationExceptionThrower,
  setValidationExceptionValues,
  stripSensitiveInput,
  throwValidationException,
  issuesToFlat,
  executionIssuesToStandardIssues,
}
