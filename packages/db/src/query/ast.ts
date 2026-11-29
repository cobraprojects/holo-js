import { SecurityError } from '../core/errors'
import type { TableDefinition } from '../schema/types'
import { typedTableOrName } from '../schema/untypedTable'

export type QueryOperator
  = | '='
    | '!='
    | '>'
    | '>='
    | '<'
    | '<='
    | 'in'
    | 'not in'
    | 'between'
    | 'not between'
    | 'like'

export type QueryDirection = 'asc' | 'desc'
export type QueryLockMode = 'update' | 'share'
export type QueryJoinType = 'inner' | 'left' | 'right' | 'cross'

export interface QuerySource {
  readonly kind: 'table'
  readonly tableName: string
  readonly alias?: string
  readonly primaryKey?: string
  readonly table?: TableDefinition
}

export interface QueryColumnSelection {
  readonly kind: 'column'
  readonly column: string
  readonly alias?: string
  readonly keyCast?: QueryKeyCast
  readonly unknownKeyKind?: QueryUnknownKeyKind
}

export function readAllColumnsSelectionTable(column: string): string | undefined {
  return column.endsWith('.*') ? column.slice(0, -2) : undefined
}

export interface QueryAggregateSelection {
  readonly kind: 'aggregate'
  readonly aggregate: 'count' | 'sum' | 'avg' | 'min' | 'max'
  readonly column: string | '*'
  readonly alias: string
  readonly emptyAsZero?: true
  readonly booleanAsNumber?: true
}

export interface QueryRawSelection {
  readonly kind: 'raw'
  readonly sql: string
  readonly bindings: readonly unknown[]
}

export interface QuerySubquerySelection {
  readonly kind: 'subquery'
  readonly query: SelectQueryPlan
  readonly alias: string
  readonly exists?: true
}

export type QueryDateBucketUnit = 'year' | 'month' | 'day' | 'hour'

export interface QueryDateBucketSelection {
  readonly kind: 'date-bucket'
  readonly unit: QueryDateBucketUnit
  readonly column: string
  readonly alias: string
  readonly timeZone?: string
}

export type QuerySelection
  = | QueryColumnSelection
    | QueryAggregateSelection
    | QueryRawSelection
    | QuerySubquerySelection
    | QueryDateBucketSelection

export function selectedColumnSource(plan: SelectQueryPlan, name: string): string {
  const selection = plan.selections.find(candidate => candidate.kind === 'column' && candidate.alias === name)
  return selection?.kind === 'column' ? selection.column : name
}

export function selectsComputedValueAs(plan: SelectQueryPlan, alias: string): boolean {
  return plan.selections.some(selection => (selection.kind === 'subquery' || selection.kind === 'aggregate') && selection.alias === alias)
}

export function dateBucketSelections(plan: SelectQueryPlan): ReadonlyMap<string, QueryDateBucketSelection> {
  return new Map(plan.selections.flatMap(selection => selection.kind === 'date-bucket' ? [[selection.alias, selection] as const] : []))
}

export type QueryKeyCast = 'exactText' | 'text' | 'integer' | 'decimal' | 'decimalText' | { readonly kind: 'decimalText', readonly places: number }

export type QueryKeyKind = 'integer' | 'decimal' | 'text'

export interface QueryUnknownKeyKind {
  readonly table: string
  readonly column: string
  readonly otherKind: QueryKeyKind
  readonly decimalPlaces?: number
}

export interface QueryKeyCasts {
  readonly left?: QueryKeyCast
  readonly right?: QueryKeyCast
  readonly unknownKind?: QueryUnknownKeyKind
}

const KEY_CASTS: Readonly<Record<QueryKeyKind, Partial<Record<QueryKeyKind, QueryKeyCast>>>> = {
  integer: { text: 'text' },
  decimal: { text: 'decimalText' },
  text: { integer: 'integer', decimal: 'decimal' },
}

export function keyCastFor(source: QueryKeyKind | undefined, lookedUp: QueryKeyKind | undefined, decimalPlaces?: number): QueryKeyCast | undefined {
  const cast = source && lookedUp ? KEY_CASTS[source][lookedUp] : undefined
  return cast === 'decimalText' && decimalPlaces !== undefined ? { kind: 'decimalText', places: decimalPlaces } : cast
}

export function hasKeyCasts(casts: QueryKeyCasts | undefined): casts is QueryKeyCasts {
  return Boolean(casts?.left || casts?.right || casts?.unknownKind)
}

export interface QueryJoinClause {
  readonly type: QueryJoinType
  readonly table?: string
  readonly definition?: TableDefinition
  readonly subquery?: SelectQueryPlan
  readonly alias?: string
  readonly lateral?: boolean
  readonly leftColumn?: string
  readonly operator?: Exclude<QueryOperator, 'in' | 'not in' | 'between' | 'not between'>
  readonly rightColumn?: string
  readonly keyCasts?: QueryKeyCasts
}

export interface QueryUnionClause {
  readonly all: boolean
  readonly query: SelectQueryPlan
}

export interface QueryHavingComparisonClause {
  readonly kind: 'comparison'
  readonly boolean?: 'and' | 'or'
  readonly expression: string
  readonly operator: Exclude<QueryOperator, 'in' | 'not in'>
  readonly value: unknown
}

export interface QueryHavingNullClause {
  readonly kind: 'null'
  readonly boolean?: 'and' | 'or'
  readonly expression: string
  readonly negated: boolean
}

export type QueryHavingClause = QueryHavingComparisonClause | QueryHavingNullClause

export interface QueryPredicate {
  readonly kind: 'comparison'
  readonly boolean?: 'and' | 'or'
  readonly column: string
  readonly operator: QueryOperator
  readonly value: unknown
  readonly valueType?: 'json' | 'date' | 'exactText'
  readonly dateBucket?: true
}

export interface QueryColumnPredicate {
  readonly kind: 'column'
  readonly boolean?: 'and' | 'or'
  readonly column: string
  readonly operator: Exclude<QueryOperator, 'in' | 'not in' | 'between' | 'not between'>
  readonly compareTo: string
  readonly dateOperands?: { readonly column: boolean, readonly compareTo: boolean }
  readonly keyCasts?: QueryKeyCasts
}

export interface QueryNullPredicate {
  readonly kind: 'null'
  readonly boolean?: 'and' | 'or'
  readonly column: string
  readonly negated: boolean
  readonly dateBucket?: true
}

export interface QueryLikePredicate {
  readonly kind: 'like'
  readonly boolean?: 'and' | 'or'
  readonly column: string
  readonly path: readonly string[]
  readonly value: string
  readonly caseSensitive: boolean
  readonly negated: boolean
}

export interface QueryBetweenColumnsPredicate {
  readonly kind: 'between-columns'
  readonly boolean?: 'and' | 'or'
  readonly subject: { readonly column: string } | { readonly value: unknown }
  readonly bounds: readonly [string, string]
  readonly negated: boolean
}

export type QueryDatePart = 'date' | 'month' | 'day' | 'year' | 'time' | 'instant'

export interface QueryDatePredicate {
  readonly kind: 'date'
  readonly boolean?: 'and' | 'or'
  readonly column: string
  readonly part: QueryDatePart
  readonly operator: Exclude<QueryOperator, 'in' | 'not in' | 'between' | 'not between'>
  readonly value: unknown
}

export type QueryJsonMode = 'value' | 'contains' | 'length' | 'key'
export type QueryFullTextMode = 'natural' | 'boolean'

export interface QueryJsonPredicate {
  readonly kind: 'json'
  readonly boolean?: 'and' | 'or'
  readonly column: string
  readonly path: readonly string[]
  readonly jsonMode: QueryJsonMode
  readonly operator?: Exclude<QueryOperator, 'in' | 'not in'>
  readonly value: unknown
}

export interface QueryFullTextPredicate {
  readonly kind: 'fulltext'
  readonly boolean?: 'and' | 'or'
  readonly columns: readonly string[]
  readonly mode: QueryFullTextMode
  readonly value: string
}

export interface QueryVectorPredicate {
  readonly kind: 'vector'
  readonly boolean?: 'and' | 'or'
  readonly column: string
  readonly vector: readonly number[]
  readonly minSimilarity: number
}

export interface QueryGroupPredicate {
  readonly kind: 'group'
  readonly boolean?: 'and' | 'or'
  readonly negated?: boolean
  readonly predicates: readonly QueryPredicateNode[]
}

export interface QueryExistsPredicate {
  readonly kind: 'exists'
  readonly boolean?: 'and' | 'or'
  readonly negated?: boolean
  readonly subquery: SelectQueryPlan
}

export interface QuerySubqueryPredicate {
  readonly mutationTargetKey?: string
  readonly kind: 'subquery'
  readonly boolean?: 'and' | 'or'
  readonly column: string
  readonly operator: Exclude<QueryOperator, 'between' | 'not between'>
  readonly subquery: SelectQueryPlan
}

export interface QueryRawPredicate {
  readonly kind: 'raw'
  readonly boolean?: 'and' | 'or'
  readonly sql: string
  readonly bindings: readonly unknown[]
}

export interface QueryIntegerInPredicate {
  readonly kind: 'integer-in'
  readonly boolean?: 'and' | 'or'
  readonly column: string
  readonly values: readonly (number | bigint)[]
}

export interface QueryRelationKeysPredicate {
  readonly kind: 'relation-keys'
  readonly keyTypeTable?: string
  readonly calendarDate?: boolean
  readonly boolean?: 'and' | 'or'
  readonly column: string
  readonly values: readonly unknown[]
  readonly valueType?: 'integer' | 'decimal' | 'real' | 'boolean' | 'blob' | 'uuid' | 'date' | 'timestamp'
}

export function serializeRelationKeys(values: readonly unknown[], formatDate: (value: Date) => string): string {
  return JSON.stringify(values.map(value => {
    if (value instanceof Uint8Array) return Buffer.from(value).toString('hex')
    if (value instanceof Date) return formatDate(value)
    if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) return BigInt(value).toString()
    return typeof value === 'bigint' ? value.toString() : value
  }))
}

export function isInlineIntegerValue(value: unknown): value is number | bigint {
  return typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value))
}

export type QueryPredicateNode
  = | QueryPredicate
    | QueryColumnPredicate
    | QueryNullPredicate
    | QueryLikePredicate
    | QueryBetweenColumnsPredicate
    | QueryDatePredicate
    | QueryJsonPredicate
    | QueryFullTextPredicate
    | QueryVectorPredicate
    | QueryGroupPredicate
    | QueryExistsPredicate
    | QuerySubqueryPredicate
    | QueryRawPredicate
    | QueryIntegerInPredicate
    | QueryRelationKeysPredicate

export type QueryOrderBy
  = | {
    readonly kind: 'column'
    readonly column: string
    readonly direction: QueryDirection
  }
  | {
    readonly kind: 'vector'
    readonly column: string
    readonly vector: readonly number[]
  }
  | {
    readonly kind: 'random'
  }
  | {
    readonly kind: 'raw'
    readonly sql: string
    readonly bindings: readonly unknown[]
  }

export interface SelectQueryPlan {
  readonly ownerPrimaryKey?: string
  readonly fixedOwnerScope?: boolean
  readonly kind: 'select'
  readonly source: QuerySource
  readonly distinct: boolean
  readonly selections: readonly QuerySelection[]
  readonly joins: readonly QueryJoinClause[]
  readonly unions: readonly QueryUnionClause[]
  readonly predicates: readonly QueryPredicateNode[]
  readonly groupBy: readonly string[]
  readonly having: readonly QueryHavingClause[]
  readonly orderBy: readonly QueryOrderBy[]
  readonly lockMode?: QueryLockMode
  readonly limit?: number
  readonly offset?: number
}

export interface InsertQueryPlan {
  readonly kind: 'insert'
  readonly source: QuerySource
  readonly ignoreConflicts: boolean
  readonly returning?: boolean
  readonly returningColumn?: string
  readonly values: readonly Record<string, unknown>[]
}

export interface InsertStatementOptions {
  readonly ignoreConflicts: boolean
  readonly returning?: boolean
  readonly returningColumn?: string
}

export interface InsertUsingQueryPlan {
  readonly kind: 'insert-using'
  readonly source: QuerySource
  readonly ignoreConflicts: boolean
  readonly columns: readonly string[]
  readonly query: SelectQueryPlan
}

export interface TruncateQueryPlan {
  readonly kind: 'truncate'
  readonly source: QuerySource
}

export interface UpsertQueryPlan {
  readonly kind: 'upsert'
  readonly source: QuerySource
  readonly returning?: boolean
  readonly values: readonly Record<string, unknown>[]
  readonly uniqueBy: readonly string[]
  readonly updateColumns: readonly string[]
}

export interface UpdateQueryPlan {
  readonly kind: 'update'
  readonly source: QuerySource
  readonly predicates: readonly QueryPredicateNode[]
  readonly returning?: boolean
  readonly values: Readonly<Record<string, QueryUpdateValue>>
}

export interface DeleteQueryPlan {
  readonly kind: 'delete'
  readonly source: QuerySource
  readonly predicates: readonly QueryPredicateNode[]
  readonly returning?: boolean
}

export type QueryPlan
  = | SelectQueryPlan
    | InsertQueryPlan
    | InsertUsingQueryPlan
    | TruncateQueryPlan
    | UpsertQueryPlan
    | UpdateQueryPlan
    | DeleteQueryPlan

export interface QueryJsonUpdateOperation {
  readonly kind: 'json-set'
  readonly path: readonly string[]
  readonly value: unknown
}

export type QueryUpdateValue
  = | unknown
    | QueryJsonUpdateOperation
    | readonly QueryJsonUpdateOperation[]

const RESERVED_ALIAS_PATTERN = /^holo_reserved_\d+$/i

export function assertUnreservedTableAlias<TAlias extends string | undefined>(alias: TAlias): TAlias {
  if (alias !== undefined && RESERVED_ALIAS_PATTERN.test(alias)) {
    throw new SecurityError(`Table alias "${alias}" is reserved: Holo names the related table of a self-relation filter holo_reserved_N.`)
  }
  return alias
}

export function parseTableReference(table: string): { readonly tableName: string, readonly alias?: string } {
  const aliasMatch = table.trim().match(/^([A-Z_][\w.]*)(?:\s+as\s+([A-Z_]\w*))?$/i)
  return {
    tableName: aliasMatch?.[1] ?? table,
    alias: assertUnreservedTableAlias(aliasMatch?.[2]),
  }
}

export function createTableSource(table: string | TableDefinition): QuerySource {
  const reference = typedTableOrName(table)
  if (typeof reference === 'string') {
    return Object.freeze({
      kind: 'table',
      ...parseTableReference(reference),
    })
  }

  return Object.freeze({
    kind: 'table',
    tableName: reference.tableName,
    table: reference,
  })
}

export function createSelectQueryPlan(source: QuerySource): SelectQueryPlan {
  return Object.freeze({
    kind: 'select',
    source,
    distinct: false,
    selections: Object.freeze([]),
    joins: Object.freeze([]),
    unions: Object.freeze([]),
    predicates: Object.freeze([]),
    groupBy: Object.freeze([]),
    having: Object.freeze([]),
    orderBy: Object.freeze([]),
  })
}

export function withDistinct(plan: SelectQueryPlan, distinct = true): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    distinct,
  })
}

export function withSource(
  plan: SelectQueryPlan,
  source: QuerySource,
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    source,
  })
}

export function withSelections(
  plan: SelectQueryPlan,
  columns: readonly string[],
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    selections: Object.freeze(columns.map(column => createQuerySelection(column))),
  })
}

export function appendSelections(
  plan: SelectQueryPlan,
  columns: readonly string[],
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    selections: Object.freeze([
      ...plan.selections,
      ...columns.map(column => createQuerySelection(column)),
    ]),
  })
}

export function appendSubquerySelection(
  plan: SelectQueryPlan,
  query: SelectQueryPlan,
  alias: string,
  exists = false,
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    selections: Object.freeze([
      ...plan.selections,
      Object.freeze({
        kind: 'subquery' as const,
        query,
        alias,
        ...(exists ? { exists: true as const } : {}),
      }),
    ]),
  })
}

export function withSubquerySelection(
  plan: SelectQueryPlan,
  query: SelectQueryPlan,
  alias: string,
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    selections: Object.freeze([Object.freeze({
      kind: 'subquery' as const,
      query,
      alias,
    })]),
  })
}

export function withAggregateSelection(
  plan: SelectQueryPlan,
  selection: QueryAggregateSelection,
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    selections: Object.freeze([Object.freeze(selection)]),
  })
}

export function withDateBucketSelection(plan: SelectQueryPlan, selection: QueryDateBucketSelection): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    selections: Object.freeze([Object.freeze(selection)]),
  })
}

export function appendDateBucketSelection(plan: SelectQueryPlan, selection: QueryDateBucketSelection): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    selections: Object.freeze([...plan.selections, Object.freeze(selection)]),
  })
}

export function appendAggregateSelection(
  plan: SelectQueryPlan,
  selection: QueryAggregateSelection,
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    selections: Object.freeze([
      ...plan.selections,
      Object.freeze(selection),
    ]),
  })
}

export function withRawSelection(
  plan: SelectQueryPlan,
  selection: QueryRawSelection,
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    selections: Object.freeze([Object.freeze(selection)]),
  })
}

export function appendRawSelection(
  plan: SelectQueryPlan,
  selection: QueryRawSelection,
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    selections: Object.freeze([
      ...plan.selections,
      Object.freeze(selection),
    ]),
  })
}

function createQuerySelection(column: string): QuerySelection {
  const aliasSeparatorIndex = column.toLowerCase().lastIndexOf(' as ')
  if (aliasSeparatorIndex > 0) {
    const selectedColumn = column.slice(0, aliasSeparatorIndex).trim()
    const alias = column.slice(aliasSeparatorIndex + 4).trim()
    if (/^[A-Z_]\w*$/i.test(alias) && selectedColumn.length > 0) {
      return Object.freeze({
        kind: 'column' as const,
        column: selectedColumn,
        alias,
      })
    }
  }

  return Object.freeze({
    kind: 'column' as const,
    column,
  })
}

export function withPredicate(
  plan: SelectQueryPlan,
  predicate: QueryPredicateNode,
): SelectQueryPlan {
  if (plan.fixedOwnerScope) {
    const group = plan.predicates[1]
    const filters = group?.kind === 'group' ? group.predicates : []
    return withOwnerFilters(plan, [...filters, Object.freeze(predicate)])
  }
  return Object.freeze({
    ...plan,
    predicates: Object.freeze([...plan.predicates, Object.freeze(predicate)]),
  })
}

export function withOwnerFilters(plan: SelectQueryPlan, filters: readonly QueryPredicateNode[]): SelectQueryPlan {
  const fixed = plan.predicates.slice(0, 1)
  const group: QueryPredicateNode = Object.freeze({ kind: 'group', predicates: Object.freeze([...filters]) })
  return Object.freeze({ ...plan, fixedOwnerScope: true, predicates: Object.freeze(filters.length ? [...fixed, group] : fixed) })
}

export function withJoin(
  plan: SelectQueryPlan,
  join: QueryJoinClause,
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    joins: Object.freeze([...plan.joins, Object.freeze(join)]),
  })
}

export function withUnion(
  plan: SelectQueryPlan,
  union: QueryUnionClause,
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    unions: Object.freeze([...plan.unions, Object.freeze(union)]),
  })
}

export function withoutPredicates(
  plan: SelectQueryPlan,
  matcher: (predicate: QueryPredicateNode) => boolean,
): SelectQueryPlan {
  if (plan.fixedOwnerScope) {
    const group = plan.predicates[1]
    return withOwnerFilters(plan, group?.kind === 'group' ? group.predicates.filter(predicate => !matcher(predicate)) : [])
  }
  return Object.freeze({
    ...plan,
    predicates: Object.freeze(plan.predicates.filter(predicate => !matcher(predicate))),
  })
}

export function withOrderBy(
  plan: SelectQueryPlan,
  orderBy: QueryOrderBy,
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    orderBy: Object.freeze([...plan.orderBy, Object.freeze(orderBy)]),
  })
}

export function withGroupBy(
  plan: SelectQueryPlan,
  columns: readonly string[],
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    groupBy: Object.freeze([...plan.groupBy, ...columns]),
  })
}

const oneOfManyAggregateMarker = Symbol('holo.oneOfManyAggregate')

const scalarExtremum = Symbol('holo.scalarExtremum')
const scalarSelections = Symbol('holo.scalarSelections')
type ScalarExtremum = { readonly kind: 'min' | 'max', readonly column: string }

export function withScalarExtremum(plan: SelectQueryPlan, extremum: ScalarExtremum | undefined): SelectQueryPlan {
  return Object.freeze({ ...plan, [scalarExtremum]: extremum })
}

export function readScalarExtremum(plan: SelectQueryPlan): ScalarExtremum | undefined {
  return (plan as SelectQueryPlan & { readonly [scalarExtremum]?: ScalarExtremum })[scalarExtremum]
}

export function withScalarSelections(plan: SelectQueryPlan): SelectQueryPlan {
  return Object.freeze({ ...plan, [scalarSelections]: true })
}

export function hasScalarSelections(plan: SelectQueryPlan): boolean {
  return (plan as SelectQueryPlan & { readonly [scalarSelections]?: boolean })[scalarSelections] === true
}

export function withOneOfManyAggregateMarker(plan: SelectQueryPlan): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    [oneOfManyAggregateMarker]: true,
  })
}

export function isOneOfManyAggregatePlan(plan: SelectQueryPlan): boolean {
  return (plan as SelectQueryPlan & Record<typeof oneOfManyAggregateMarker, unknown>)[oneOfManyAggregateMarker] === true
}

export function withLockMode(
  plan: SelectQueryPlan,
  lockMode?: QueryLockMode,
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    lockMode,
  })
}

export function withHaving(
  plan: SelectQueryPlan,
  clause: QueryHavingClause,
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    having: Object.freeze([...plan.having, Object.freeze(clause)]),
  })
}

export function replaceOrderBy(
  plan: SelectQueryPlan,
  orderBy: readonly QueryOrderBy[],
): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    orderBy: Object.freeze(orderBy.map(entry => Object.freeze(entry))),
  })
}

export function withLimit(plan: SelectQueryPlan, limit?: number): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    limit,
  })
}

export function withOffset(plan: SelectQueryPlan, offset?: number): SelectQueryPlan {
  return Object.freeze({
    ...plan,
    offset,
  })
}

export function createInsertQueryPlan(
  source: QuerySource,
  values: readonly Record<string, unknown>[],
  options: { ignoreConflicts?: boolean, returning?: boolean, returningColumn?: string } = {},
): InsertQueryPlan {
  return Object.freeze({
    kind: 'insert',
    source,
    ignoreConflicts: options.ignoreConflicts ?? false,
    returning: options.returning === true,
    returningColumn: options.returningColumn,
    values: Object.freeze(values.map(value => Object.freeze({ ...value }))),
  })
}

export function createUpsertQueryPlan(
  source: QuerySource,
  values: readonly Record<string, unknown>[],
  uniqueBy: readonly string[],
  updateColumns: readonly string[],
  options: { readonly returning?: boolean } = {},
): UpsertQueryPlan {
  return Object.freeze({
    kind: 'upsert',
    source,
    returning: options.returning === true,
    values: Object.freeze(values.map(value => Object.freeze({ ...value }))),
    uniqueBy: Object.freeze([...uniqueBy]),
    updateColumns: Object.freeze([...updateColumns]),
  })
}

export function createUpdateQueryPlan(
  source: QuerySource,
  predicates: readonly QueryPredicateNode[],
  values: Readonly<Record<string, unknown>>,
  options: { readonly returning?: boolean } = {},
): UpdateQueryPlan {
  return Object.freeze({
    kind: 'update',
    source,
    predicates: Object.freeze([...predicates]),
    returning: options.returning === true,
    values: Object.freeze({ ...values }),
  })
}

export function createInsertUsingQueryPlan(
  source: QuerySource,
  columns: readonly string[],
  query: SelectQueryPlan,
  options: { readonly ignoreConflicts?: boolean } = {},
): InsertUsingQueryPlan {
  return Object.freeze({
    kind: 'insert-using',
    source,
    ignoreConflicts: options.ignoreConflicts === true,
    columns: Object.freeze([...columns]),
    query,
  })
}

export function createTruncateQueryPlan(source: QuerySource): TruncateQueryPlan {
  return Object.freeze({ kind: 'truncate', source })
}

export function createDeleteQueryPlan(
  source: QuerySource,
  predicates: readonly QueryPredicateNode[],
  options: { readonly returning?: boolean } = {},
): DeleteQueryPlan {
  return Object.freeze({
    kind: 'delete',
    source,
    predicates: Object.freeze([...predicates]),
    returning: options.returning === true,
  })
}
