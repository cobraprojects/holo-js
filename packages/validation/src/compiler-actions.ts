import * as v from 'valibot'
import { isSafeRecordInput, isWebFileLike } from './contracts-support'
import type { FieldDefinition, FieldKind } from './contracts-types'

export function exactSizeAction(definition: FieldDefinition, value: number, message?: string, outputKind?: FieldKind) {
  const fallback = message ?? defaultSizeMessage(definition.kind, value)

  if (definition.kind === 'record') return v.entries(value, fallback)

  if (definition.kind === 'union') {
    return v.check((input: unknown) => unionSize(input, false, outputKind) === value, fallback)
  }

  if (definition.kind === 'string' || definition.kind === 'array') {
    return v.length(value, fallback)
  }

  return v.check((input: unknown) => input === value, fallback)
}

export function minAction(definition: FieldDefinition, value: number, message?: string, outputKind?: FieldKind) {
  const fallback = message ?? defaultMinMessage(definition.kind, value)

  if (definition.kind === 'record') return v.minEntries(value, fallback)

  if (definition.kind === 'union') {
    return v.check((input: unknown) => unionSize(input, !definition.sensitive, outputKind) >= value, fallback)
  }

  if (definition.kind === 'file') {
    const fileMinimum = v.check((input: unknown) => isWebFileLike(input) && typeof input.size === 'number' && input.size >= value, fallback)
    const minimum = v.minValue(value, message ?? defaultMinMessage('number', value))
    return {
      ...fileMinimum,
      '~run'(dataset, config) {
        if (isWebFileLike(dataset.value) && typeof dataset.value.size === 'number') return fileMinimum['~run'](dataset, config)
        return minimum['~run'](dataset as Parameters<typeof minimum['~run']>[0], config)
      },
    } satisfies v.GenericValidation
  }

  if (definition.kind === 'string' && !definition.sensitive) {
    return v.check((input: unknown) => typeof input === 'string' && input.trim().length >= value, fallback)
  }

  if (definition.kind === 'string' || definition.kind === 'array') {
    return v.minLength(value, fallback)
  }

  return v.minValue(value, fallback)
}

export function maxAction(definition: FieldDefinition, value: number, message?: string, outputKind?: FieldKind) {
  const fallback = message ?? defaultMaxMessage(definition.kind, value)

  if (definition.kind === 'record') return v.maxEntries(value, fallback)

  if (definition.kind === 'union') {
    return v.check((input: unknown) => unionSize(input, false, outputKind) <= value, fallback)
  }

  if (definition.kind === 'string' || definition.kind === 'array') {
    return v.maxLength(value, fallback)
  }

  return v.maxValue(value, fallback)
}

function unionSize(input: unknown, trim: boolean, outputKind?: FieldKind): number {
  if (typeof input === 'string') return (trim ? input.trim() : input).length
  if (Array.isArray(input)) return input.length
  if (outputKind === 'record' && isSafeRecordInput(input)) return Object.keys(input).length
  if (isWebFileLike(input) && typeof input.size === 'number') return input.size
  if (isSafeRecordInput(input)) return Object.keys(input).length
  return typeof input === 'number' ? input : Number.NaN
}

export function digitsAction(name: 'digits' | 'minDigits' | 'maxDigits', count: number, message?: string) {
  const qualifier = name === 'minDigits' ? 'at least' : name === 'maxDigits' ? 'at most' : 'exactly'
  const fallback = message ?? `This field must have ${qualifier} ${count} ${pluralize(count, 'digit', 'digits')}.`
  return v.check((input: unknown) => {
    if (typeof input !== 'number' || !Number.isInteger(input) || input < 0) return false
    const decimal = input.toString()
    const exponentIndex = decimal.indexOf('e')
    const digits = exponentIndex === -1 ? decimal.length : Number(decimal.slice(exponentIndex + 1)) + 1
    if (name === 'minDigits') return digits >= count
    if (name === 'maxDigits') return digits <= count
    return digits === count
  }, fallback)
}

function defaultMaxMessage(kind: FieldKind, value: number): string {
  if (kind === 'string') {
    return `This field must be ${value} ${pluralize(value, 'character', 'characters')} or fewer.`
  }

  if (kind === 'array' || kind === 'record') {
    return `This field must contain ${value} ${pluralize(value, 'item', 'items')} or fewer.`
  }

  return `This field must be ${value} or less.`
}

function defaultMinMessage(kind: FieldKind, value: number): string {
  if (kind === 'file') {
    return `The selected file must be at least ${value} ${pluralize(value, 'byte', 'bytes')}.`
  }

  if (kind === 'string') {
    return `This field must be at least ${value} ${pluralize(value, 'character', 'characters')}.`
  }

  if (kind === 'array' || kind === 'record') {
    return `This field must contain at least ${value} ${pluralize(value, 'item', 'items')}.`
  }

  return `This field must be ${value} or greater.`
}

function defaultSizeMessage(kind: FieldKind, value: number): string {
  if (kind === 'string') {
    return `This field must be exactly ${value} ${pluralize(value, 'character', 'characters')}.`
  }

  if (kind === 'array' || kind === 'record') {
    return `This field must contain exactly ${value} ${pluralize(value, 'item', 'items')}.`
  }

  return `This field must be exactly ${value}.`
}

function pluralize(value: number, singular: string, plural: string): string {
  return value === 1 ? singular : plural
}

export function asPipeItem(value: unknown): v.PipeItem<unknown, unknown, v.BaseIssue<unknown>> | v.PipeItemAsync<unknown, unknown, v.BaseIssue<unknown>> {
  return value as v.PipeItem<unknown, unknown, v.BaseIssue<unknown>> | v.PipeItemAsync<unknown, unknown, v.BaseIssue<unknown>>
}

export function stringSchema(message?: string) { return v.string(message ?? 'This field must be text.') }
export function numberSchema(message?: string) { return v.number(message ?? 'This field must be a number.') }
export function booleanSchema(message?: string) { return v.boolean(message ?? 'This field must be true or false.') }
export function dateSchema(message?: string) { return v.date(message ?? 'This field must be a valid date.') }
export function emailAction(message?: string) { return v.email(message ?? 'This field must be a valid email address.') }
export function urlAction(message?: string) { return v.url(message ?? 'This field must be a valid URL.') }
export function uuidAction(message?: string) { return v.uuid(message ?? 'This field must be a valid UUID.') }
export function integerAction(message?: string) { return v.integer(message ?? 'This field must be an integer.') }
