import * as v from 'valibot'
import {
  type FieldDefinition,
  type FormLikeValidationInput,
  type InferSchemaData,
  type InferValidationSchemaData,
  type SchemaInputShape,
  type StandardSchemaV1Issue,
  type StandardSchemaV1Result,
  type ValidationResult,
  type ValidationSchema,
  ValidationContractError,
  type FieldRule,
} from './contracts-types'
import {
  coerceFieldValue,
  coerceShapeInput,
  createErrorBag,
  isPlainObject,
  isWebFileLike,
  issuesToFlat,
  MalformedInputError,
  normalizeFormData,
  normalizeRequestInput,
  parseByteSize,
} from './contracts-support'

import { checkFieldConfirmations, createExecutionNode, resolveRuleMessage, usesConfirmationOutput, type CompiledSchema, type ExecutionNode, type FieldExecution } from './contracts-execution'

function resolveDateRuleValue(value: unknown): Date | undefined {
  /* v8 ignore next 8 -- public rule builders normalize Date arguments to ISO strings before runtime resolution */
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      return undefined
    }

    return value
  }

  if (typeof value === 'string') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? undefined : parsed
  }

  return undefined
}

function startOfToday(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0)
}

function endOfToday(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999)
}

function isSameLocalDay(left: Date, right: Date): boolean {
  return left.getFullYear() === right.getFullYear()
    && left.getMonth() === right.getMonth()
    && left.getDate() === right.getDate()
}

type ExecutionIssues = Map<string, { readonly path: readonly string[]; readonly messages: string[] }>

function issueMessages(issues: ExecutionIssues, path: readonly string[]): string[] {
  const key = JSON.stringify(path)
  let entry = issues.get(key)
  if (!entry) {
    entry = { path, messages: [] }
    issues.set(key, entry)
  }
  return entry.messages
}

function pushIssue(issues: ExecutionIssues, path: readonly string[], message: string): void {
  issueMessages(issues, path).push(message)
}

function prependIssue(issues: ExecutionIssues, path: readonly string[], message: string): void {
  issueMessages(issues, path).unshift(message)
}

function formatByteSizeLimit(value: number | string, bytes: number): string {
  if (typeof value === 'number') {
    return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`
  }

  const trimmed = value.trim()
  return `${trimmed.slice(0, -2)} ${trimmed.slice(-2).toUpperCase()}`
}

function getRule(definition: FieldDefinition, name: FieldRule['name']): FieldRule | undefined {
  return definition.rules.find(rule => rule.name === name)
}

function hasOwnProperty(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function applyFieldChecks(
  execution: FieldExecution,
  issues: ExecutionIssues,
): void {
  const path = execution.node.path
  const { definition, shapeValue: shapeRuleValue } = execution
  const requiredRule = getRule(definition, 'required')
  if (requiredRule && execution.requiredMissing) {
    issues.delete(JSON.stringify(path))
    prependIssue(issues, path, resolveRuleMessage(requiredRule, 'This field is required.'))
    return
  }

  if (!execution.baseValid || shapeRuleValue === undefined || shapeRuleValue === null) return

  for (const rule of definition.rules) {
    switch (rule.name) {
      case 'currentPassword':
      case 'custom':
      case 'customAsync': {
        const message = execution.customIssues.get(rule)
        if (message !== undefined) pushIssue(issues, path, message)
        break
      }
      case 'confirmed': {
        if (execution.confirmationResults.get(rule) === false) {
          pushIssue(issues, path, resolveRuleMessage(rule, 'This field does not match its confirmation.'))
        }
        break
      }
      case 'before':
      case 'after':
      case 'beforeOrEqual':
      case 'afterOrEqual':
      case 'today':
      case 'beforeToday':
      case 'todayOrBefore':
      case 'beforeOrToday':
      case 'afterToday':
      case 'todayOrAfter':
      case 'afterOrToday': {
        const dateValue = shapeRuleValue instanceof Date ? shapeRuleValue : resolveDateRuleValue(shapeRuleValue)
        if (!dateValue) {
          pushIssue(issues, path, resolveRuleMessage(rule, 'This field must be a valid date.'))
          break
        }

        const targetDate = resolveDateRuleValue(rule.args[0])
        const todayStart = startOfToday()
        const todayEnd = endOfToday()

        if (rule.name === 'before' && targetDate && !(dateValue.getTime() < targetDate.getTime())) {
          pushIssue(issues, path, resolveRuleMessage(rule, `This field must be before ${targetDate.toISOString()}.`))
        }

        if (rule.name === 'after' && targetDate && !(dateValue.getTime() > targetDate.getTime())) {
          pushIssue(issues, path, resolveRuleMessage(rule, `This field must be after ${targetDate.toISOString()}.`))
        }

        if (rule.name === 'beforeOrEqual' && targetDate && !(dateValue.getTime() <= targetDate.getTime())) {
          pushIssue(issues, path, resolveRuleMessage(rule, `This field must be before or equal to ${targetDate.toISOString()}.`))
        }

        if (rule.name === 'afterOrEqual' && targetDate && !(dateValue.getTime() >= targetDate.getTime())) {
          pushIssue(issues, path, resolveRuleMessage(rule, `This field must be after or equal to ${targetDate.toISOString()}.`))
        }

        if (rule.name === 'today' && !isSameLocalDay(dateValue, todayStart)) {
          pushIssue(issues, path, resolveRuleMessage(rule, 'This field must be today.'))
        }

        if (rule.name === 'beforeToday' && !(dateValue.getTime() < todayStart.getTime())) {
          pushIssue(issues, path, resolveRuleMessage(rule, 'This field must be before today.'))
        }

        if ((rule.name === 'todayOrBefore' || rule.name === 'beforeOrToday') && !(dateValue.getTime() <= todayEnd.getTime())) {
          pushIssue(issues, path, resolveRuleMessage(rule, 'This field must be today or before.'))
        }

        if (rule.name === 'afterToday' && !(dateValue.getTime() > todayEnd.getTime())) {
          pushIssue(issues, path, resolveRuleMessage(rule, 'This field must be after today.'))
        }

        if ((rule.name === 'todayOrAfter' || rule.name === 'afterOrToday') && !(dateValue.getTime() >= todayStart.getTime())) {
          pushIssue(issues, path, resolveRuleMessage(rule, 'This field must be today or after.'))
        }

        break
      }
      case 'max': {
        const sized = execution.sizedValues.has(rule) ? execution.sizedValues.get(rule) : shapeRuleValue
        const fileSize = isWebFileLike(sized) ? sized.size : undefined
        if (definition.kind === 'file' && typeof fileSize === 'number') {
          const rawLimit = rule.args[0] as number | string
          const limit = parseByteSize(rawLimit)
          if (fileSize > limit) {
            pushIssue(issues, path, resolveRuleMessage(rule, `The selected file must be ${formatByteSizeLimit(rawLimit, limit)} or smaller.`))
          }
        }
        break
      }
      case 'size': {
        const sized = execution.sizedValues.has(rule) ? execution.sizedValues.get(rule) : shapeRuleValue
        const fileSize = isWebFileLike(sized) ? sized.size : undefined
        if (definition.kind === 'file' && typeof fileSize === 'number' && typeof rule.args[0] === 'number') {
          if (fileSize !== rule.args[0]) {
            pushIssue(issues, path, resolveRuleMessage(rule, `The selected file must be exactly ${formatByteSizeLimit(rule.args[0], rule.args[0])}.`))
          }
        }
        break
      }
      default:
        break
    }
  }
}

function valueAtPath(value: unknown, path: readonly string[]): unknown {
  let current = value
  for (const key of path) {
    if (Array.isArray(current)) current = current[Number(key)]
    else if (isPlainObject(current) && hasOwnProperty(current, key)) current = current[key]
    else return undefined
  }
  return current
}

function checkExecutionConfirmations(field: FieldExecution, rawInput: unknown, deferOutput = false): void {
  const { node } = field
  checkFieldConfirmations(
    field,
    node.parent?.field ? node.parent.field.shapeValue : node.parent?.output,
    node.parent?.field ? node.parent.field.inputValue : node.parent?.input,
    node.path.length ? valueAtPath(rawInput, node.path.slice(0, -1)) : undefined,
    deferOutput,
  )
}

function applyExecutionChecks(
  node: ExecutionNode,
  rawInput: unknown,
  issues: ExecutionIssues,
  deferOutput = false,
): void {
  if (node.field) {
    checkExecutionConfirmations(node.field, rawInput, deferOutput)
    applyFieldChecks(node.field, issues)
  }
  for (const child of node.children) {
    applyExecutionChecks(child, rawInput, issues)
  }
}

export async function unionBranchIssue(
  node: ExecutionNode,
  config: Parameters<CompiledSchema['~run']>[1] | undefined,
): Promise<string | undefined> {
  let root = node
  while (root.parent) root = root.parent
  const { field } = node
  const resolveConfirmation = node.parent?.resolveConfirmation
  const deferred = config && resolveConfirmation && field?.checks.some(({ rule }) =>
    usesConfirmationOutput(field.definition, rule))
    ? { config, resolveConfirmation, field }
    : undefined
  const issues: ExecutionIssues = new Map()
  applyExecutionChecks(node, root.rawInput, issues, deferred !== undefined)
  const issue = issues.values().next().value?.messages[0]
  if (issue !== undefined || !deferred) return issue

  await deferred.resolveConfirmation(node.path.at(-1) ?? '_value', deferred.config)
  checkExecutionConfirmations(deferred.field, root.rawInput)
  for (const [rule, matches] of deferred.field.confirmationResults) {
    if (!matches) return resolveRuleMessage(rule, 'This field does not match its confirmation.')
  }
  return undefined
}

async function runValidation(
  coerced: unknown,
  rawInput: unknown,
  compile: (node: ExecutionNode) => CompiledSchema,
): Promise<{ success: boolean; output: unknown; issues: ExecutionIssues }> {
  const execution = createExecutionNode()
  execution.rawInput = rawInput
  const compiled = compile(execution)
  const result = await v.safeParseAsync(compiled, coerced)
  const issues: ExecutionIssues = new Map()

  if (!result.success) {
    for (const issue of result.issues) {
      if (issue.type !== 'raw_check') {
        pushIssue(issues, issue.path?.map(segment => String(segment.key)) ?? [], issue.message)
      }
    }
  }

  applyExecutionChecks(execution, rawInput, issues)

  return { success: issues.size === 0, output: result.output, issues }
}

export function executionIssuesToStandardIssues(flat: ExecutionIssues): StandardSchemaV1Issue[] {
  const issues: StandardSchemaV1Issue[] = []
  for (const { path, messages } of flat.values()) {
    for (const message of messages) {
      issues.push({
        message,
        path: path.length ? path.map(key => ({ key })) : undefined,
      })
    }
  }
  return issues
}

export function createSchemaStandardValidate<TShape extends SchemaInputShape>(
  fields: TShape,
  compile: (node: ExecutionNode) => CompiledSchema,
): (value: unknown) => Promise<StandardSchemaV1Result<InferSchemaData<TShape>>> {
  return async (value: unknown) => {
    const result = await runValidation(coerceShapeInput(fields, value), value, compile)
    if (!result.success) {
      return { issues: executionIssuesToStandardIssues(result.issues) }
    }
    return { value: result.output as InferSchemaData<TShape> }
  }
}

export function createFieldStandardValidate<TOutput>(
  definition: FieldDefinition,
  compile: (node: ExecutionNode) => CompiledSchema,
): (value: unknown) => Promise<StandardSchemaV1Result<TOutput>> {
  return async (value: unknown) => {
    const result = await runValidation(coerceFieldValue(definition, value), value, compile)
    if (!result.success) {
      return { issues: executionIssuesToStandardIssues(result.issues) }
    }
    return { value: result.output as TOutput }
  }
}

export function summarizeErrors(flattened: Record<string, readonly string[]>): string {
  const firstEntry = Object.entries(flattened)[0]
  if (!firstEntry) {
    return 'Validation failed.'
  }

  const [path, messages] = firstEntry
  return path === '_root'
    ? (messages[0] ?? 'Validation failed.')
    : `${path}: ${messages[0] ?? 'Validation failed.'}`
}

async function normalizeInput(input: FormLikeValidationInput) {
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return normalizeRequestInput(input)
  }

  if (typeof FormData !== 'undefined' && input instanceof FormData) {
    return {
      source: 'form-data',
      value: normalizeFormData(input),
    }
  }

  if (input instanceof URLSearchParams) {
    return {
      source: 'search-params',
      value: normalizeFormData(input),
    }
  }

  if (isPlainObject(input)) {
    return {
      source: 'object',
      value: input,
    }
  }

  throw new ValidationContractError('Validation input must be a Request, FormData, URLSearchParams, or plain object.')
}

export async function validateInternal<TSchema extends ValidationSchema>(
  input: FormLikeValidationInput,
  schemaDefinition: TSchema,
): Promise<ValidationResult<InferValidationSchemaData<TSchema>>> {
  let normalized: Awaited<ReturnType<typeof normalizeInput>>
  try {
    normalized = await normalizeInput(input)
  } catch (error) {
    if (!(error instanceof MalformedInputError)) throw error
    return {
      valid: false,
      submitted: true,
      values: {},
      errors: createErrorBag<InferValidationSchemaData<TSchema>>({ _root: [error.message] }),
    }
  }

  const coerced = coerceShapeInput(schemaDefinition.fields, normalized.value)
  const result = await schemaDefinition['~standard'].validate(normalized.value)

  if (result.issues) {
    return {
      valid: false,
      submitted: true,
      values: coerced as Partial<InferValidationSchemaData<TSchema>>,
      errors: createErrorBag<InferValidationSchemaData<TSchema>>(issuesToFlat(result.issues)),
    }
  }

  return {
    valid: true,
    submitted: true,
    data: result.value as InferValidationSchemaData<TSchema>,
    values: result.value as InferValidationSchemaData<TSchema>,
    errors: createErrorBag<InferValidationSchemaData<TSchema>>(),
  }
}
