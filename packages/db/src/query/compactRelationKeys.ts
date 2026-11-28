import type { AnyColumnDefinition, LogicalColumnKind } from '../schema/types'
import type { QueryRelationKeysPredicate } from './ast'

const RELATION_KEY_VALUE_TYPES: Partial<Record<LogicalColumnKind, QueryRelationKeysPredicate['valueType']>> = {
  integer: 'integer',
  bigInteger: 'integer',
  decimal: 'decimal',
  real: 'real',
  boolean: 'boolean',
  blob: 'blob',
  uuid: 'uuid',
  date: 'date',
  datetime: 'timestamp',
  timestamp: 'timestamp',
}

export function compactRelationKeys(column: string, definition: Pick<AnyColumnDefinition, 'kind' | 'idStrategy'> | undefined, values: readonly unknown[], calendarDate: boolean, dialect: string): QueryRelationKeysPredicate | undefined {
  if ((definition?.kind === 'json' && dialect !== 'sqlite') || definition?.kind === 'vector') return undefined
  const valueType = definition?.kind === 'id'
    ? definition.idStrategy === 'autoIncrement' ? 'integer' : definition.idStrategy === 'uuid' ? 'uuid' : undefined
    : definition && RELATION_KEY_VALUE_TYPES[definition.kind]
  const compatible = values.every(value => {
    if (value === null) return true
    if (valueType === 'blob') return value instanceof Uint8Array
    if (typeof value === 'string') return true
    if (!definition) return Number.isSafeInteger(value)
    if (valueType === 'timestamp' || valueType === 'date') return value instanceof Date && Number.isFinite(value.getTime())
    if (valueType === 'boolean') return typeof value === 'boolean' || value === 0 || value === 1
    return (valueType === 'integer' || valueType === 'decimal' || valueType === 'real') && (typeof value === 'bigint' || Number.isFinite(value))
  })
  return compatible ? { kind: 'relation-keys', column, values, valueType, calendarDate } : undefined
}
