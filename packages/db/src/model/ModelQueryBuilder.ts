import { createHash } from 'node:crypto'
import { CompilerError, ConfigurationError, HydrationError, ModelNotFoundException, RelationError } from '../core/errors'
import { readNumericValue } from '../schema/normalization'
import type { QueryCacheConfig, QueryCacheTtlInput } from '../cache'
import {
  createCursorPaginator,
  createPaginator,
  createSimplePaginator,
} from '../query/paginator'
import {
  assertPositiveInteger,
  normalizePaginationParameterName,
  resolveCursorPaginationOptions,
} from '../query/pagination'
import { queryBatches, visitRows } from '../query/traversal'
import { aliasTableSource, projectModelRows, requalifyTableSource, resolveAggregateSource, scopeOwnerWrites, TableQueryBuilder, whereResolvedColumn } from '../query/TableQueryBuilder'
import { knownJoinedColumns, resolveSourceColumnName, selectionOutputName, selectsJoinedColumn } from '../query/modelRowProjection'
import { readAllColumnsSelectionTable } from '../query/ast'
import type { JoinedTableName } from '../query/selectionTypes'
import { resolveMorphSelector } from './morphRegistry'
import { snapshotAttributes } from './entityRuntime'
import type { ModelCollection } from './collection'
import type { DatabaseContext } from '../core/DatabaseContext'
import type { DriverExecutionResult } from '../core/types'
import type {
  CursorPaginatedResult,
  CursorPaginationOptions,
  PaginatedResult,
  PaginationMeta,
  PaginationOptions,
  SimplePaginatedResult,
  SimplePaginationMeta,
} from '../query/types'
import type { TableDefinition } from '../schema/types'
import type { Entity } from './Entity'
import type { EmptyScopeMap, ModelScopeMethods, ModelScopesDefinition } from './types'
import type {
  EntityWithLoaded,
  ModelAggregateLoad,
  ModelAttributeKey,
  ModelCastDefinition,
  ModelArithmeticColumnName,
  ModelWritableAttributeKey,
  ModelWritableColumnName,
  ModelWritableJsonColumnPath,
  ModelAggregateColumn,
  ModelColumnName,
  ModelOrderColumn,
  ModelColumnReference,
  ModelJsonColumnPath,
  ModelInsertPayload,
  ModelRecord,
  ModelRelationName,
  ModelRelationPath,
  ModelSelectableColumn,
  RelatedColumnNameForRelationPath,
  RelationConstraintFor,
  RelationConstraintMapGuarded,
  RelationConstraintRecord,
  RelationNameConstraintRecord,
  RelationDefinition,
  RelationMap,
  ResolveEagerLoads,
  SerializedEntityWithLoaded,
  ModelUpdatePayload,
  WithAggregateAttributes,
} from './types'
import type { ModelRepository } from './ModelRepository'
import type { RelationAggregateMethods, RelationAggregateQueryResult } from './relationAggregateTypes'

type BuilderCallback<TBuilder> = (query: TBuilder) => unknown
type ValueBuilderCallback<TBuilder, TValue> = (query: TBuilder, value: TValue) => unknown
type RelationConstraint = (query: ModelQueryBuilder<TableDefinition>) => unknown
type MorphRelationConstraint = (query: ModelQueryBuilder<TableDefinition>, morphType: string) => unknown
type SubqueryBuilder<TSubTable extends TableDefinition = TableDefinition>
  = TableQueryBuilder<TSubTable, Record<string, unknown>> | ModelQueryBuilder<TSubTable>
type RelationFilter = {
  relation: string
  negate: boolean
  constraint?: RelationConstraint
  boolean?: 'and' | 'or'
  morphTypes?: readonly string[]
}
type MorphEntityTarget = {
  exists(): boolean
  getRepository(): {
    definition: {
      morphClass: string
      primaryKey: string
    }
  }
  get(key: string): unknown
}
type MorphModelTarget = {
  definition?: {
    morphClass?: string
  }
}
type MorphRelationTypeInput = string | MorphModelTarget | readonly (string | MorphModelTarget)[]
type MorphTypeSelector = string | MorphModelTarget | MorphEntityTarget | null
type EagerLoad = {
  relation: string
  constraint?: RelationConstraint
}
type RelationWithRelatedModel = Extract<RelationDefinition, { kind: 'belongsTo' | 'belongsToMany' | 'morphToMany' | 'morphedByMany' }>
const BELONGS_TO_RELATION_KINDS: readonly RelationDefinition['kind'][] = ['belongsTo']
const MANY_TO_MANY_RELATION_KINDS: readonly RelationDefinition['kind'][] = ['belongsToMany', 'morphToMany', 'morphedByMany']
type TableQueryPredicates<TTable extends TableDefinition> =
  ReturnType<TableQueryBuilder<TTable, Record<string, unknown>>['getPlan']>['predicates']

export const bindOwnerRelation = Symbol('bindOwnerRelation')
export const applyNamedGlobalScope = Symbol('applyNamedGlobalScope')

interface OwnerRelationProjection {
  readonly linkCursorKeys?: readonly string[]
  readonly selections: readonly string[]
  readonly extract?: (row: Record<string, unknown>) => readonly [string, unknown]
}

export const whereIntegerKeysIn = Symbol('whereIntegerKeysIn')
export const withoutRelationLoads = Symbol('withoutRelationLoads')
export const loadRelationsOn = Symbol('loadRelationsOn')

type ModelScopeFunction = (query: object, ...args: readonly unknown[]) => unknown

const MODEL_QUERY_BUILDER_RESERVED_NAMES: readonly string[] = [
  'then',
  'repository',
  'tableQuery',
  'eagerLoads',
  'relationFilters',
  'aggregateLoads',
  'queryCasts',
  'scopePredicates',
  'softDeleteMode',
]

export function assertModelScopeNameAvailable(name: string): void {
  if (name in ModelQueryBuilderBase.prototype || MODEL_QUERY_BUILDER_RESERVED_NAMES.includes(name)) {
    throw new ConfigurationError(`Model scope "${name}" conflicts with a ModelQueryBuilder member of the same name.`)
  }
}

class ModelQueryBuilderBase<
  TTable extends TableDefinition = TableDefinition,
  TRelations extends RelationMap = RelationMap,
  TLoaded = unknown,
  TScopes extends ModelScopesDefinition = EmptyScopeMap,
  TJoinedTables extends string = never,
> {
  readonly #ownerRelation?: OwnerRelationProjection
  #captureReplayValues = false
  #globalScopeNames?: ReadonlySet<string>
  #rebuildWithoutScopes?: (names: ReadonlySet<string>) => ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>

  constructor(
    private readonly repository: ModelRepository<TTable, TScopes>,
    private readonly tableQuery: TableQueryBuilder<TTable, Record<string, unknown>>,
    private readonly eagerLoads: readonly EagerLoad[] = [],
    private readonly relationFilters: readonly RelationFilter[] = [],
    private readonly aggregateLoads: readonly ModelAggregateLoad[] = [],
    private readonly queryCasts: Readonly<Record<string, ModelCastDefinition>> = {},
    private readonly scopePredicates: TableQueryPredicates<TTable> = [],
    private readonly softDeleteMode: 'with' | 'without' | 'only' = 'with',
    ownerRelation?: OwnerRelationProjection,
  ) {
    this.#ownerRelation = ownerRelation
    const scopes = this.repository.definition.scopes as Readonly<Record<string, ModelScopeFunction>>
    for (const [name, scope] of Object.entries(scopes)) {
      Object.defineProperty(this, name, {
        value: (...args: readonly unknown[]) => scope(this, ...args),
      })
    }
  }

  getConnection(): DatabaseContext {
    return this.tableQuery.getConnection()
  }

  getConnectionName(): string {
    return this.tableQuery.getConnectionName()
  }

  getTableQueryBuilder(): TableQueryBuilder<TTable, Record<string, unknown>> {
    return this.selectOrderedAggregates(this.scopedTableQuery())
  }

  private scopedTableQuery(): TableQueryBuilder<TTable, Record<string, unknown>> {
    const column = this.repository.getDeletedAtColumn()
    if (this.scopePredicates.length === 0 && (!column || this.softDeleteMode === 'with')) return this.tableQuery

    const predicates = this.tableQuery.getPlan().predicates
    let query = this.tableQuery.withPredicates([
      ...this.scopePredicates,
      ...(!this.#ownerRelation && predicates.length > 0 ? [{ kind: 'group' as const, predicates }] : []),
    ])
    if (column && this.softDeleteMode !== 'with') {
      const source = query.getPlan().source
      const reference = `${source.alias ?? source.tableName}.${column}` as never
      query = this.softDeleteMode === 'only' ? query.whereNotNull(reference) : query.whereNull(reference)
    }
    return this.#ownerRelation ? scopeOwnerWrites(query, this.repository.definition.primaryKey, predicates) : query
  }

  private selectJoinedCursorColumns(): {
    readonly query: ModelQueryBuilderBase<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
    readonly cursorColumns: readonly string[]
  } {
    const plan = this.tableQuery.getPlan()
    const aliasedColumns = new Set(plan.selections.flatMap(selection => selection.kind === 'column' && selection.alias ? [selection.column] : []))
    const joinedOrders = plan.orderBy.flatMap(order => {
      if (!plan.joins.length || order.kind !== 'column' || aliasedColumns.has(order.column) || resolveSourceColumnName(plan.source, order.column) !== undefined) return []
      const pivotOrder = this.#ownerRelation?.linkCursorKeys && (order.column.startsWith('__holo_pivot.') || this.#ownerRelation.linkCursorKeys.includes(order.column))
      return pivotOrder || selectsJoinedColumn(plan, order.column) ? [order.column] : []
    })
    if (joinedOrders.length === 0) return { query: this, cursorColumns: [] }
    if (plan.distinct || plan.groupBy.length > 0) {
      throw new CompilerError(`Cannot cursor paginate a distinct or grouped joined "${plan.source.tableName}" model query by "${joinedOrders[0]}". Select it under an alias and order by that alias.`)
    }
    if (plan.unions.length > 0) {
      throw new CompilerError(`Cannot cursor paginate a union of joined "${plan.source.tableName}" model queries by "${joinedOrders[0]}". Select it under an alias in each query and order by that alias.`)
    }
    const connectionName = this.getConnectionName()
    const reservedNames = new Set([
      ...Object.keys(plan.source.table?.columns ?? {}),
      ...plan.joins.flatMap(join => knownJoinedColumns(join, connectionName) ?? []),
      ...plan.selections.flatMap(selection => selectionOutputName(selection) ?? []),
    ])
    const suffix = createHash('sha256').update(JSON.stringify([
      plan.source.alias ?? plan.source.tableName,
      plan.joins.map(join => join.alias ?? join.table),
      plan.selections.map(selection => selection.kind === 'column' ? [selection.column, selection.alias] : selectionOutputName(selection)),
      joinedOrders,
    ])).digest('hex').slice(0, 12)
    const freeAlias = (index: number): string => reservedNames.has(`__holo_cursor_${suffix}_${index}`) ? freeAlias(index + 1) : `__holo_cursor_${suffix}_${index}`
    const cursorColumns = joinedOrders.map(() => {
      const alias = freeAlias(0)
      reservedNames.add(alias)
      return alias
    })
    const selected = plan.selections.length === 0 ? this.select('*' as never) : this
    return {
      query: selected.addSelect(...joinedOrders.map((column, index) => `${column} as ${cursorColumns[index]}`) as never[]) as ModelQueryBuilderBase<TTable, TRelations, TLoaded, TScopes, TJoinedTables>,
      cursorColumns,
    }
  }

  private qualifiedKeyName(tableQuery = this.tableQuery): ModelColumnName<TTable> {
    const { source } = tableQuery.getPlan()
    return `${source.alias ?? source.tableName}.${this.repository.definition.primaryKey}` as ModelColumnName<TTable>
  }

  private getModelRowsQuery(): TableQueryBuilder<TTable, Record<string, unknown>> {
    const query = this.getTableQueryBuilder()
    const selections = this.#ownerRelation?.selections
    return (selections?.length ? query.addSelect(...selections as never[]) : query)[projectModelRows]().query
  }

  private assertModelRowSelections(): void {
    this.getTableQueryBuilder()[projectModelRows]()
  }

  applyGlobalScope(scope: (query: ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>) => ModelQueryBuilder<TTable, TRelations, TLoaded>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    const query = scope(this.asScopedBuilder())
    if (this.#ownerRelation && this.#ownerRelation !== query.#ownerRelation) throw new RelationError('The scope must return a query for the same owner relationship.')
    const predicates = query.tableQuery.getPlan().predicates
    return this.#remember(new ModelQueryBuilderBase<TTable, TRelations, TLoaded, TScopes, TJoinedTables>(
      this.repository,
      query.tableQuery.withPredicates([]),
      query.eagerLoads,
      query.relationFilters,
      query.aggregateLoads,
      query.queryCasts,
      [...query.scopePredicates, ...(predicates.length > 0 ? [{ kind: 'group' as const, predicates }] : [])],
      query.softDeleteMode,
      this.#ownerRelation,
    ) as ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>, query => query.applyGlobalScope(scope))
  }

  [bindOwnerRelation](
    bind: (table: TableQueryBuilder<TTable, Record<string, unknown>>, excludedGlobalScopes: readonly string[]) => TableQueryBuilder<TTable, Record<string, unknown>>,
    projection: OwnerRelationProjection = { selections: [] },
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    if (this.tableQuery.getPlan().unions.length) throw new RelationError('An owner relationship cannot include an unscoped union.')
    const predicates = this.tableQuery.getPlan().predicates
    const excludedGlobalScopes = Object.keys(this.repository.definition.globalScopes).filter(name => !this.#globalScopeNames?.has(name))
    const table = bind(this.tableQuery.withPredicates([]), excludedGlobalScopes)
    const ownerPredicates = table.getPlan().predicates
    return this.#remember(new ModelQueryBuilderBase<TTable, TRelations, TLoaded, TScopes, TJoinedTables>(
      this.repository,
      scopeOwnerWrites(table.withPredicates([]), this.repository.definition.primaryKey),
      this.eagerLoads,
      this.relationFilters,
      this.aggregateLoads,
      this.queryCasts,
      [...this.scopePredicates, ...[predicates, ownerPredicates].filter(group => group.length).map(group => ({ kind: 'group' as const, predicates: group }))],
      this.softDeleteMode,
      projection,
    ) as ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>, query => query[bindOwnerRelation](bind, projection))
  }

  private collectNestedPredicates(
    callback: BuilderCallback<ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>>,
  ): TableQueryPredicates<TTable> {
    const alias = this.tableQuery.getPlan().source.alias
    const tableQuery = this.repository.createTableQuery(this.getConnection())
    const nested = new ModelQueryBuilderBase<TTable, TRelations, TLoaded, TScopes, TJoinedTables>(
      this.repository,
      alias === undefined ? tableQuery : aliasTableSource(tableQuery, alias),
    ) as ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
    nested.#captureReplayValues = this.#captureReplayValues || this.#rebuildWithoutScopes !== undefined
    const callbackResult = callback(nested)
    const result = callbackResult instanceof ModelQueryBuilderBase ? callbackResult : nested
    return result.getTableQueryBuilder().getPlan().predicates
  }

  private replayNestedPredicates(
    query: TableQueryBuilder<TTable, Record<string, unknown>>,
    predicates: TableQueryPredicates<TTable>,
  ): TableQueryBuilder<TTable, Record<string, unknown>> {
    let next = query
    for (const predicate of predicates) {
      next = new TableQueryBuilder(
        this.repository.definition.table,
        this.getConnection(),
        {
          ...next.getPlan(),
          predicates: Object.freeze([...next.getPlan().predicates, predicate]),
        },
      )
    }

    return next
  }

  from(table: string): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    if (this.#ownerRelation) throw new RelationError('Changing the relationship source would discard its owner constraint.')
    return this.clone(rows => rows.from(table) as unknown as TableQueryBuilder<TTable, Record<string, unknown>>)
  }

  where(
    callback: BuilderCallback<ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  where(column: ModelColumnName<TTable> | ModelJsonColumnPath<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  where(
    columnOrCallback: ModelColumnName<TTable> | ModelJsonColumnPath<TTable> | BuilderCallback<ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>>,
    operator?: unknown,
    value?: unknown,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    if (typeof columnOrCallback === 'function') {
      const predicates = this.collectNestedPredicates(columnOrCallback)
      if (predicates.length === 0) {
        return this.asScopedBuilder()
      }

      return this.clone(rows => rows.where(query => this.replayNestedPredicates(query, predicates)))
    }

    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.where(columnOrCallback as never, operator, value))
  }

  orWhere(
    callback: BuilderCallback<ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  orWhere(column: ModelColumnName<TTable> | ModelJsonColumnPath<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  orWhere(
    columnOrCallback: ModelColumnName<TTable> | ModelJsonColumnPath<TTable> | BuilderCallback<ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>>,
    operator?: unknown,
    value?: unknown,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    if (typeof columnOrCallback === 'function') {
      const predicates = this.collectNestedPredicates(columnOrCallback)
      if (predicates.length === 0) {
        return this.asScopedBuilder()
      }

      return this.clone(rows => rows.orWhere(query => this.replayNestedPredicates(query, predicates)))
    }

    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.orWhere(columnOrCallback as never, operator, value))
  }

  whereNot(
    callback: BuilderCallback<ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    const predicates = this.collectNestedPredicates(callback)
    if (predicates.length === 0) {
      return this.asScopedBuilder()
    }

    return this.clone(rows => rows.whereNot(query => this.replayNestedPredicates(query, predicates)))
  }

  orWhereNot(
    callback: BuilderCallback<ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    const predicates = this.collectNestedPredicates(callback)
    if (predicates.length === 0) {
      return this.asScopedBuilder()
    }

    return this.clone(rows => rows.orWhereNot(query => this.replayNestedPredicates(query, predicates)))
  }

  whereExists<TSubTable extends TableDefinition>(
    subquery: SubqueryBuilder<TSubTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.whereExists(this.normalizeExistsSubquery(subquery)))
  }

  orWhereExists<TSubTable extends TableDefinition>(
    subquery: SubqueryBuilder<TSubTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.orWhereExists(this.normalizeExistsSubquery(subquery)))
  }

  whereNotExists<TSubTable extends TableDefinition>(
    subquery: SubqueryBuilder<TSubTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.whereNotExists(this.normalizeExistsSubquery(subquery)))
  }

  orWhereNotExists<TSubTable extends TableDefinition>(
    subquery: SubqueryBuilder<TSubTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.orWhereNotExists(this.normalizeExistsSubquery(subquery)))
  }

  whereSub<TSubTable extends TableDefinition>(
    column: ModelColumnName<TTable>,
    operator: '!=' | '=' | '>' | '>=' | '<' | '<=' | 'in' | 'not in' | 'like',
    subquery: SubqueryBuilder<TSubTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.whereSub(column as never, operator, this.normalizeExistsSubquery(subquery)))
  }

  orWhereSub<TSubTable extends TableDefinition>(
    column: ModelColumnName<TTable>,
    operator: '!=' | '=' | '>' | '>=' | '<' | '<=' | 'in' | 'not in' | 'like',
    subquery: SubqueryBuilder<TSubTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.orWhereSub(column as never, operator, this.normalizeExistsSubquery(subquery)))
  }

  whereInSub<TSubTable extends TableDefinition>(
    column: ModelColumnName<TTable>,
    subquery: SubqueryBuilder<TSubTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.whereInSub(column as never, this.normalizeExistsSubquery(subquery)))
  }

  whereNotInSub<TSubTable extends TableDefinition>(
    column: ModelColumnName<TTable>,
    subquery: SubqueryBuilder<TSubTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.whereNotInSub(column as never, this.normalizeExistsSubquery(subquery)))
  }

  whereKey(value: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([value], (rows, value) => rows[whereResolvedColumn](() => this.qualifiedKeyName(rows), Array.isArray(value) ? 'in' : '=', value))
  }

  whereKeyNot(value: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([value], (rows, value) => rows[whereResolvedColumn](() => this.qualifiedKeyName(rows), Array.isArray(value) ? 'not in' : '!=', value))
  }

  whereNull(column: ModelColumnName<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.whereNull(column as never))
  }

  orWhereNull(column: ModelColumnName<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.orWhereNull(column as never))
  }

  whereNotNull(column: ModelColumnName<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.whereNotNull(column as never))
  }

  orWhereNotNull(column: ModelColumnName<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.orWhereNotNull(column as never))
  }

  when<TValue>(
    value: TValue,
    callback: ValueBuilderCallback<ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>, TValue>,
    defaultCallback?: ValueBuilderCallback<ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>, TValue>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    if (value) {
      return this.resolveBuilder(callback(this.asScopedBuilder(), value))
    }

    return this.resolveBuilder(defaultCallback?.(this.asScopedBuilder(), value))
  }

  unless<TValue>(
    value: TValue,
    callback: ValueBuilderCallback<ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>, TValue>,
    defaultCallback?: ValueBuilderCallback<ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>, TValue>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    if (!value) {
      return this.resolveBuilder(callback(this.asScopedBuilder(), value))
    }

    return this.resolveBuilder(defaultCallback?.(this.asScopedBuilder(), value))
  }

  orderByDesc(column: ModelOrderColumn<TTable, TLoaded>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.orderBy(column, 'desc')
  }

  orderBy(column: ModelOrderColumn<TTable, TLoaded>, direction: 'asc' | 'desc' = 'asc'): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.orderBy(column as never, direction))
  }

  latest(column: ModelOrderColumn<TTable, TLoaded> = 'created_at' as ModelColumnName<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.orderBy(column, 'desc')
  }

  oldest(column: ModelOrderColumn<TTable, TLoaded> = 'created_at' as ModelColumnName<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.orderBy(column, 'asc')
  }

  inRandomOrder(): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.inRandomOrder())
  }

  reorder(column?: ModelOrderColumn<TTable, TLoaded>, direction: 'asc' | 'desc' = 'asc'): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.reorder(column as never, direction))
  }

  private selectOrderedAggregates(query: TableQueryBuilder<TTable, Record<string, unknown>>): TableQueryBuilder<TTable, Record<string, unknown>> {
    const plan = query.getPlan()
    const orderedColumns = new Set(plan.orderBy.flatMap(order => order.kind === 'column' ? [order.column] : []))
    const effectiveLoads = new Map(this.aggregateLoads.map(load => [this.repository.relationAggregateKey(load), load]))
    const ordered = [...effectiveLoads].filter(([key]) => orderedColumns.has(key)).map(([, load]) => load)
    if (ordered.length === 0) return query
    const source = plan.source.alias ?? plan.source.tableName
    const selectsOwnColumns = plan.selections.length === 0
      || plan.selections.some(selection => selection.kind === 'column' && !selection.alias && readAllColumnsSelectionTable(selection.column) === source)
    const outputNames = [...plan.selections.map(selectionOutputName), ...(selectsOwnColumns ? Object.keys(plan.source.table?.columns ?? {}) : [])]
    const conflict = outputNames.find(name => name !== undefined && effectiveLoads.has(name) && orderedColumns.has(name))
    if (conflict !== undefined) {
      throw new RelationError(`Cannot order by the "${conflict}" relation aggregate on model "${this.repository.definition.name}": the query also selects a column named "${conflict}".`)
    }
    const selected = plan.selections.length === 0 ? query.select(`${source}.*` as never) : query
    return ordered.reduce((current, load) => this.repository.selectRelationAggregate(current, load), selected)
  }

  lock(mode: 'update' | 'share'): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.lock(mode))
  }

  lockForUpdate(): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.lockForUpdate())
  }

  sharedLock(): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.sharedLock())
  }

  withoutGlobalScope(name: string): ModelQueryBuilder<TTable, TRelations, unknown, TScopes> {
    return this.#removeGlobalScopes([name])
  }

  withoutGlobalScopes(names?: readonly string[]): ModelQueryBuilder<TTable, TRelations, unknown, TScopes> {
    const query = this.#removeGlobalScopes(names?.length ? names : [...this.#globalScopeNames ?? []])
    return !this.#ownerRelation && !names?.length ? query.withTrashed() : query
  }

  #removeGlobalScopes(names: readonly string[]): ModelQueryBuilder<TTable, TRelations, unknown, TScopes> {
    const excludesAppliedScope = names.some(name => this.#globalScopeNames?.has(name))
    const query = excludesAppliedScope ? this.#rebuildWithoutScopes?.(new Set(names)) : undefined
    return (query ?? this.asScopedBuilder()) as ModelQueryBuilder<TTable, TRelations, unknown, TScopes>
  }

  limit(value?: number): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.limit(value))
  }

  offset(value?: number): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.offset(value))
  }

  skip(value: number): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.offset(value)
  }

  take(value: number): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.limit(value)
  }

  forPage(page: number, perPage = 15): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.forPage(page, perPage))
  }

  select(...columns: readonly ModelSelectableColumn<TTable, TJoinedTables>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows =>
      (rows as TableQueryBuilder<TableDefinition, Record<string, unknown>>).select(...columns) as TableQueryBuilder<TTable, Record<string, unknown>>,
    )
  }

  addSelect(...columns: readonly ModelSelectableColumn<TTable, TJoinedTables>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows =>
      (rows as TableQueryBuilder<TableDefinition, Record<string, unknown>>).addSelect(...columns) as TableQueryBuilder<TTable, Record<string, unknown>>,
    )
  }

  selectSub<TSubTable extends TableDefinition>(
    query: SubqueryBuilder<TSubTable>,
    alias: string,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.selectSub(this.normalizeExistsSubquery(query), alias))
  }

  addSelectSub<TSubTable extends TableDefinition>(
    query: SubqueryBuilder<TSubTable>,
    alias: string,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.addSelectSub(this.normalizeExistsSubquery(query), alias))
  }

  distinct(): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.distinct())
  }

  withCasts(casts: Record<string, ModelCastDefinition>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    const additions = this.#rebuildWithoutScopes ? { ...casts } : casts
    return this.#remember(new ModelQueryBuilderBase<TTable, TRelations, TLoaded, TScopes, TJoinedTables>(
      this.repository,
      this.tableQuery,
      this.eagerLoads,
      this.relationFilters,
      this.aggregateLoads,
      Object.freeze({
        ...this.queryCasts,
        ...additions,
      }),
      this.scopePredicates,
      this.softDeleteMode,
      this.#ownerRelation,
    ) as ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>, query => query.withCasts(additions))
  }

  whereColumn(column: ModelColumnReference<TTable>, compareTo: ModelColumnReference<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  whereColumn(column: ModelColumnReference<TTable>, operator: '!=' | '=' | '>' | '>=' | '<' | '<=' | 'like', compareTo: ModelColumnReference<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  whereColumn(column: ModelColumnReference<TTable>, operatorOrCompareTo: string, compareTo?: ModelColumnReference<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return typeof compareTo === 'undefined'
      ? this.clone(rows => rows.whereColumn(column as never, operatorOrCompareTo as never))
      : this.clone(rows => rows.whereColumn(column as never, operatorOrCompareTo as never, compareTo as never))
  }

  orWhereColumn(column: ModelColumnReference<TTable>, compareTo: ModelColumnReference<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  orWhereColumn(column: ModelColumnReference<TTable>, operator: '!=' | '=' | '>' | '>=' | '<' | '<=' | 'like', compareTo: ModelColumnReference<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  orWhereColumn(column: ModelColumnReference<TTable>, operatorOrCompareTo: string, compareTo?: ModelColumnReference<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return typeof compareTo === 'undefined'
      ? this.clone(rows => rows.orWhereColumn(column as never, operatorOrCompareTo as never))
      : this.clone(rows => rows.orWhereColumn(column as never, operatorOrCompareTo as never, compareTo as never))
  }

  whereIn<TSubTable extends TableDefinition>(column: ModelColumnName<TTable>, values: readonly unknown[] | SubqueryBuilder<TSubTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([this.normalizeWhereInValues(values)], (rows, values) => rows.whereIn(column as never, values))
  }

  orWhereIn<TSubTable extends TableDefinition>(column: ModelColumnName<TTable>, values: readonly unknown[] | SubqueryBuilder<TSubTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([this.normalizeWhereInValues(values)], (rows, values) => rows.orWhereIn(column as never, values))
  }

  [withoutRelationLoads](): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.#remember(new ModelQueryBuilderBase<TTable, TRelations, TLoaded, TScopes, TJoinedTables>(
      this.repository,
      this.tableQuery,
      [],
      this.relationFilters,
      [],
      this.queryCasts,
      this.scopePredicates,
      this.softDeleteMode,
      this.#ownerRelation,
    ) as ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>, query => query[withoutRelationLoads]())
  }

  async [loadRelationsOn](entities: readonly Entity<TTable, TRelations>[]): Promise<void> {
    await this.repository.loadRelations(entities, this.eagerLoads)
    await this.repository.loadRelationAggregates(entities, this.aggregateLoads)
  }

  [whereIntegerKeysIn](values: readonly (number | bigint)[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([values], (rows, values) => rows.withPredicates([
      ...rows.getPlan().predicates,
      { kind: 'integer-in', boolean: 'and', column: this.qualifiedKeyName(rows), values },
    ]))
  }

  whereNotIn<TSubTable extends TableDefinition>(column: ModelColumnName<TTable>, values: readonly unknown[] | SubqueryBuilder<TSubTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([this.normalizeWhereInValues(values)], (rows, values) => rows.whereNotIn(column as never, values))
  }

  orWhereNotIn<TSubTable extends TableDefinition>(column: ModelColumnName<TTable>, values: readonly unknown[] | SubqueryBuilder<TSubTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([this.normalizeWhereInValues(values)], (rows, values) => rows.orWhereNotIn(column as never, values))
  }

  whereBetween(
    column: ModelColumnName<TTable>,
    range: readonly [unknown, unknown],
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([range], (rows, range) => rows.whereBetween(column as never, range))
  }

  orWhereBetween(
    column: ModelColumnName<TTable>,
    range: readonly [unknown, unknown],
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([range], (rows, range) => rows.orWhereBetween(column as never, range))
  }

  whereNotBetween(
    column: ModelColumnName<TTable>,
    range: readonly [unknown, unknown],
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([range], (rows, range) => rows.whereNotBetween(column as never, range))
  }

  orWhereNotBetween(
    column: ModelColumnName<TTable>,
    range: readonly [unknown, unknown],
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([range], (rows, range) => rows.orWhereNotBetween(column as never, range))
  }

  whereBetweenColumns(column: ModelColumnName<TTable>, columns: readonly [ModelColumnName<TTable>, ModelColumnName<TTable>]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.whereBetweenColumns(column as never, columns as never))
  }

  orWhereBetweenColumns(column: ModelColumnName<TTable>, columns: readonly [ModelColumnName<TTable>, ModelColumnName<TTable>]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.orWhereBetweenColumns(column as never, columns as never))
  }

  whereNotBetweenColumns(column: ModelColumnName<TTable>, columns: readonly [ModelColumnName<TTable>, ModelColumnName<TTable>]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.whereNotBetweenColumns(column as never, columns as never))
  }

  orWhereNotBetweenColumns(column: ModelColumnName<TTable>, columns: readonly [ModelColumnName<TTable>, ModelColumnName<TTable>]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.orWhereNotBetweenColumns(column as never, columns as never))
  }

  whereValueBetween(value: unknown, columns: readonly [ModelColumnName<TTable>, ModelColumnName<TTable>]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([value, columns], (rows, value, columns) => rows.whereValueBetween(value, columns as never))
  }

  orWhereValueBetween(value: unknown, columns: readonly [ModelColumnName<TTable>, ModelColumnName<TTable>]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([value, columns], (rows, value, columns) => rows.orWhereValueBetween(value, columns as never))
  }

  whereValueNotBetween(value: unknown, columns: readonly [ModelColumnName<TTable>, ModelColumnName<TTable>]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([value, columns], (rows, value, columns) => rows.whereValueNotBetween(value, columns as never))
  }

  orWhereValueNotBetween(value: unknown, columns: readonly [ModelColumnName<TTable>, ModelColumnName<TTable>]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([value, columns], (rows, value, columns) => rows.orWhereValueNotBetween(value, columns as never))
  }

  wherePast(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.wherePast(columns as never))
  }

  orWherePast(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.orWherePast(columns as never))
  }

  whereNowOrPast(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.whereNowOrPast(columns as never))
  }

  orWhereNowOrPast(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.orWhereNowOrPast(columns as never))
  }

  whereFuture(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.whereFuture(columns as never))
  }

  orWhereFuture(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.orWhereFuture(columns as never))
  }

  whereNowOrFuture(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.whereNowOrFuture(columns as never))
  }

  orWhereNowOrFuture(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.orWhereNowOrFuture(columns as never))
  }

  whereToday(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.whereToday(columns as never))
  }

  orWhereToday(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.orWhereToday(columns as never))
  }

  whereBeforeToday(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.whereBeforeToday(columns as never))
  }

  orWhereBeforeToday(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.orWhereBeforeToday(columns as never))
  }

  whereTodayOrBefore(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.whereTodayOrBefore(columns as never))
  }

  orWhereTodayOrBefore(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.orWhereTodayOrBefore(columns as never))
  }

  whereAfterToday(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.whereAfterToday(columns as never))
  }

  orWhereAfterToday(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.orWhereAfterToday(columns as never))
  }

  whereTodayOrAfter(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.whereTodayOrAfter(columns as never))
  }

  orWhereTodayOrAfter(columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns], (rows, columns) => rows.orWhereTodayOrAfter(columns as never))
  }

  whereLike(column: ModelJsonColumnPath<TTable>, value: string, caseSensitive = false): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.whereLike(column as never, value, caseSensitive))
  }

  orWhereLike(column: ModelJsonColumnPath<TTable>, value: string, caseSensitive = false): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.orWhereLike(column as never, value, caseSensitive))
  }

  whereNotLike(column: ModelJsonColumnPath<TTable>, value: string, caseSensitive = false): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.whereNotLike(column as never, value, caseSensitive))
  }

  orWhereNotLike(column: ModelJsonColumnPath<TTable>, value: string, caseSensitive = false): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.orWhereNotLike(column as never, value, caseSensitive))
  }

  whereAny(columns: readonly ModelColumnName<TTable>[], operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns, operator, value], (rows, columns, operator, value) => rows.whereAny(columns as never, operator, value))
  }

  orWhereAny(columns: readonly ModelColumnName<TTable>[], operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns, operator, value], (rows, columns, operator, value) => rows.orWhereAny(columns as never, operator, value))
  }

  whereAll(columns: readonly ModelColumnName<TTable>[], operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns, operator, value], (rows, columns, operator, value) => rows.whereAll(columns as never, operator, value))
  }

  orWhereAll(columns: readonly ModelColumnName<TTable>[], operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns, operator, value], (rows, columns, operator, value) => rows.orWhereAll(columns as never, operator, value))
  }

  whereNone(columns: readonly ModelColumnName<TTable>[], operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns, operator, value], (rows, columns, operator, value) => rows.whereNone(columns as never, operator, value))
  }

  orWhereNone(columns: readonly ModelColumnName<TTable>[], operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns, operator, value], (rows, columns, operator, value) => rows.orWhereNone(columns as never, operator, value))
  }

  join<const TJoinedTable extends string>(
    table: TJoinedTable,
    leftColumn: ModelColumnReference<TTable>,
    operator: '!=' | '=' | '>' | '>=' | '<' | '<=' | 'like',
    rightColumn: ModelColumnReference<TTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables | JoinedTableName<TJoinedTable>> {
    return this.clone(rows => rows.join(table, leftColumn as never, operator, rightColumn as never))
  }

  leftJoin<const TJoinedTable extends string>(
    table: TJoinedTable,
    leftColumn: ModelColumnReference<TTable>,
    operator: '!=' | '=' | '>' | '>=' | '<' | '<=' | 'like',
    rightColumn: ModelColumnReference<TTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables | JoinedTableName<TJoinedTable>> {
    return this.clone(rows => rows.leftJoin(table, leftColumn as never, operator, rightColumn as never))
  }

  rightJoin<const TJoinedTable extends string>(
    table: TJoinedTable,
    leftColumn: ModelColumnReference<TTable>,
    operator: '!=' | '=' | '>' | '>=' | '<' | '<=' | 'like',
    rightColumn: ModelColumnReference<TTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables | JoinedTableName<TJoinedTable>> {
    return this.clone(rows => rows.rightJoin(table, leftColumn as never, operator, rightColumn as never))
  }

  crossJoin<const TJoinedTable extends string>(table: TJoinedTable): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables | JoinedTableName<TJoinedTable>> {
    return this.clone(rows => rows.crossJoin(table))
  }

  joinSub<TSubTable extends TableDefinition, const TJoinedTable extends string>(
    query: SubqueryBuilder<TSubTable>,
    alias: TJoinedTable,
    leftColumn: ModelColumnReference<TTable>,
    operator: '!=' | '=' | '>' | '>=' | '<' | '<=' | 'like',
    rightColumn: ModelColumnReference<TTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables | TJoinedTable> {
    return this.clone(rows => rows.joinSub(this.normalizeExistsSubquery(query), alias, leftColumn as never, operator, rightColumn as never))
  }

  leftJoinSub<TSubTable extends TableDefinition, const TJoinedTable extends string>(
    query: SubqueryBuilder<TSubTable>,
    alias: TJoinedTable,
    leftColumn: ModelColumnReference<TTable>,
    operator: '!=' | '=' | '>' | '>=' | '<' | '<=' | 'like',
    rightColumn: ModelColumnReference<TTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables | TJoinedTable> {
    return this.clone(rows => rows.leftJoinSub(this.normalizeExistsSubquery(query), alias, leftColumn as never, operator, rightColumn as never))
  }

  rightJoinSub<TSubTable extends TableDefinition, const TJoinedTable extends string>(
    query: SubqueryBuilder<TSubTable>,
    alias: TJoinedTable,
    leftColumn: ModelColumnReference<TTable>,
    operator: '!=' | '=' | '>' | '>=' | '<' | '<=' | 'like',
    rightColumn: ModelColumnReference<TTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables | TJoinedTable> {
    return this.clone(rows => rows.rightJoinSub(this.normalizeExistsSubquery(query), alias, leftColumn as never, operator, rightColumn as never))
  }

  joinLateral<TSubTable extends TableDefinition, const TJoinedTable extends string>(
    query: SubqueryBuilder<TSubTable>,
    alias: TJoinedTable,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables | TJoinedTable> {
    return this.clone(rows => rows.joinLateral(this.normalizeExistsSubquery(query), alias))
  }

  leftJoinLateral<TSubTable extends TableDefinition, const TJoinedTable extends string>(
    query: SubqueryBuilder<TSubTable>,
    alias: TJoinedTable,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables | TJoinedTable> {
    return this.clone(rows => rows.leftJoinLateral(this.normalizeExistsSubquery(query), alias))
  }

  union<TSubTable extends TableDefinition>(
    query: SubqueryBuilder<TSubTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    if (this.#ownerRelation) throw new RelationError('Changing the relationship source would discard its owner constraint.')
    return this.clone(rows => rows.union(this.normalizeExistsSubquery(query)))
  }

  unionAll<TSubTable extends TableDefinition>(
    query: SubqueryBuilder<TSubTable>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    if (this.#ownerRelation) throw new RelationError('Changing the relationship source would discard its owner constraint.')
    return this.clone(rows => rows.unionAll(this.normalizeExistsSubquery(query)))
  }

  groupBy(...columns: readonly ModelColumnName<TTable>[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.groupBy(...columns))
  }

  having(expression: string, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.having(expression, operator, value))
  }

  havingBetween(expression: string, range: readonly [unknown, unknown]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([range], (rows, range) => rows.havingBetween(expression, range))
  }

  orHaving(expression: string, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.orHaving(expression, operator, value))
  }

  orHavingBetween(expression: string, range: readonly [unknown, unknown]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([range], (rows, range) => rows.orHavingBetween(expression, range))
  }

  havingNotBetween(expression: string, range: readonly [unknown, unknown]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([range], (rows, range) => rows.havingNotBetween(expression, range))
  }

  orHavingNotBetween(expression: string, range: readonly [unknown, unknown]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([range], (rows, range) => rows.orHavingNotBetween(expression, range))
  }

  havingNull(expressions: string | readonly string[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([expressions], (rows, expressions) => rows.havingNull(expressions))
  }

  orHavingNull(expressions: string | readonly string[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([expressions], (rows, expressions) => rows.orHavingNull(expressions))
  }

  havingNotNull(expressions: string | readonly string[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([expressions], (rows, expressions) => rows.havingNotNull(expressions))
  }

  orHavingNotNull(expressions: string | readonly string[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([expressions], (rows, expressions) => rows.orHavingNotNull(expressions))
  }

  unsafeWhere(sql: string, bindings: readonly unknown[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([bindings], (rows, bindings) => rows.unsafeWhere(sql, bindings))
  }

  orUnsafeWhere(sql: string, bindings: readonly unknown[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([bindings], (rows, bindings) => rows.orUnsafeWhere(sql, bindings))
  }

  whereDate(column: ModelColumnName<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.whereDate(column as never, operator, value))
  }

  orWhereDate(column: ModelColumnName<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.orWhereDate(column as never, operator, value))
  }

  whereMonth(column: ModelColumnName<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.whereMonth(column as never, operator, value))
  }

  orWhereMonth(column: ModelColumnName<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.orWhereMonth(column as never, operator, value))
  }

  whereDay(column: ModelColumnName<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.whereDay(column as never, operator, value))
  }

  orWhereDay(column: ModelColumnName<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.orWhereDay(column as never, operator, value))
  }

  whereYear(column: ModelColumnName<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.whereYear(column as never, operator, value))
  }

  orWhereYear(column: ModelColumnName<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.orWhereYear(column as never, operator, value))
  }

  whereTime(column: ModelColumnName<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.whereTime(column as never, operator, value))
  }

  orWhereTime(column: ModelColumnName<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.orWhereTime(column as never, operator, value))
  }

  whereJson(columnPath: ModelJsonColumnPath<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.whereJson(columnPath as never, operator, value))
  }

  orWhereJson(columnPath: ModelJsonColumnPath<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.orWhereJson(columnPath as never, operator, value))
  }

  whereJsonContains(columnPath: ModelJsonColumnPath<TTable>, value: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([value], (rows, value) => rows.whereJsonContains(columnPath as never, value))
  }

  orWhereJsonContains(columnPath: ModelJsonColumnPath<TTable>, value: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([value], (rows, value) => rows.orWhereJsonContains(columnPath as never, value))
  }

  whereJsonDoesntContain(columnPath: ModelJsonColumnPath<TTable>, value: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([value], (rows, value) => rows.whereJsonDoesntContain(columnPath as never, value))
  }

  orWhereJsonDoesntContain(columnPath: ModelJsonColumnPath<TTable>, value: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([value], (rows, value) => rows.orWhereJsonDoesntContain(columnPath as never, value))
  }

  whereJsonContainsKey(columnPath: ModelJsonColumnPath<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.whereJsonContainsKey(columnPath as never))
  }

  orWhereJsonContainsKey(columnPath: ModelJsonColumnPath<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.orWhereJsonContainsKey(columnPath as never))
  }

  whereJsonDoesntContainKey(columnPath: ModelJsonColumnPath<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.whereJsonDoesntContainKey(columnPath as never))
  }

  orWhereJsonDoesntContainKey(columnPath: ModelJsonColumnPath<TTable>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows.orWhereJsonDoesntContainKey(columnPath as never))
  }

  whereJsonLength(columnPath: ModelJsonColumnPath<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.whereJsonLength(columnPath as never, operator, value))
  }

  orWhereJsonLength(columnPath: ModelJsonColumnPath<TTable>, operator: unknown, value?: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([operator, value], (rows, operator, value) => rows.orWhereJsonLength(columnPath as never, operator, value))
  }

  whereFullText(
    columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[],
    value: string,
    options: { mode?: 'natural' | 'boolean' } = {},
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns, options], (rows, columns, options) => rows.whereFullText(columns as never, value, options))
  }

  orWhereFullText(
    columns: ModelColumnName<TTable> | readonly ModelColumnName<TTable>[],
    value: string,
    options: { mode?: 'natural' | 'boolean' } = {},
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([columns, options], (rows, columns, options) => rows.orWhereFullText(columns as never, value, options))
  }

  whereVectorSimilarTo(
    column: ModelColumnName<TTable>,
    vector: readonly number[],
    minSimilarity = 0,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([vector], (rows, vector) => rows.whereVectorSimilarTo(column as never, vector, minSimilarity))
  }

  orWhereVectorSimilarTo(
    column: ModelColumnName<TTable>,
    vector: readonly number[],
    minSimilarity = 0,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([vector], (rows, vector) => rows.orWhereVectorSimilarTo(column as never, vector, minSimilarity))
  }

  unsafeOrderBy(sql: string, bindings: readonly unknown[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([bindings], (rows, bindings) => rows.unsafeOrderBy(sql, bindings))
  }

  with<TPaths extends readonly ModelRelationPath<TRelations>[]>(...relations: TPaths): ModelQueryBuilder<TTable, TRelations, TLoaded & ResolveEagerLoads<TRelations, TPaths>, TScopes, TJoinedTables>
  with<TPath extends ModelRelationPath<TRelations>>(relation: TPath, constraint: RelationConstraintFor<TRelations, TPath>): ModelQueryBuilder<TTable, TRelations, TLoaded & ResolveEagerLoads<TRelations, readonly [TPath]>, TScopes, TJoinedTables>
  with<TConstraints extends RelationConstraintMapGuarded<TRelations, TConstraints>>(relations: TConstraints): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  with<TPaths extends readonly ModelRelationPath<TRelations>[]>(relations: TPaths): ModelQueryBuilder<TTable, TRelations, TLoaded & ResolveEagerLoads<TRelations, TPaths>, TScopes, TJoinedTables>
  with(
    first: ModelRelationPath<TRelations> | RelationConstraintRecord<TRelations> | readonly ModelRelationPath<TRelations>[],
    second?: ModelRelationPath<TRelations> | RelationConstraint,
    ...rest: readonly ModelRelationPath<TRelations>[]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- return type varies per overload
  ): ModelQueryBuilder<TTable, TRelations, any, TScopes, TJoinedTables> {
    const specs = this.normalizeEagerLoads(first, second, rest)
    return this.#withEagerLoadSpecs(specs)
  }

  #withEagerLoadSpecs(specs: readonly EagerLoad[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.#remember(new ModelQueryBuilderBase<TTable, TRelations, TLoaded, TScopes, TJoinedTables>(
      this.repository,
      this.tableQuery,
      this.mergeEagerLoads(specs),
      this.relationFilters,
      this.aggregateLoads,
      this.queryCasts,
      this.scopePredicates,
      this.softDeleteMode,
      this.#ownerRelation,
    ) as ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>, query => query.#withEagerLoadSpecs(specs))
  }

  has(relation: ModelRelationPath<TRelations>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.withRelationFilter({ relation, negate: false, boolean: 'and' })
  }

  orHas(relation: ModelRelationPath<TRelations>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.withRelationFilter({ relation, negate: false, boolean: 'or' })
  }

  whereHas<TPath extends ModelRelationPath<TRelations>>(
    relation: TPath,
    constraint?: RelationConstraintFor<TRelations, TPath>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  whereHas(relation: ModelRelationPath<TRelations>, constraint?: RelationConstraint): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.withRelationFilter({ relation, negate: false, constraint, boolean: 'and' })
  }

  orWhereHas<TPath extends ModelRelationPath<TRelations>>(
    relation: TPath,
    constraint?: RelationConstraintFor<TRelations, TPath>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  orWhereHas(relation: ModelRelationPath<TRelations>, constraint?: RelationConstraint): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.withRelationFilter({ relation, negate: false, constraint, boolean: 'or' })
  }

  doesntHave(relation: ModelRelationPath<TRelations>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.withRelationFilter({ relation, negate: true, boolean: 'and' })
  }

  orDoesntHave(relation: ModelRelationPath<TRelations>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.withRelationFilter({ relation, negate: true, boolean: 'or' })
  }

  whereDoesntHave<TPath extends ModelRelationPath<TRelations>>(
    relation: TPath,
    constraint?: RelationConstraintFor<TRelations, TPath>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  whereDoesntHave(relation: ModelRelationPath<TRelations>, constraint?: RelationConstraint): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.withRelationFilter({ relation, negate: true, constraint, boolean: 'and' })
  }

  orWhereDoesntHave<TPath extends ModelRelationPath<TRelations>>(
    relation: TPath,
    constraint?: RelationConstraintFor<TRelations, TPath>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  orWhereDoesntHave(relation: ModelRelationPath<TRelations>, constraint?: RelationConstraint): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.withRelationFilter({ relation, negate: true, constraint, boolean: 'or' })
  }

  whereRelation<TRelationPath extends ModelRelationPath<TRelations>>(
    relation: TRelationPath,
    column: RelatedColumnNameForRelationPath<TRelations, TRelationPath>,
    operator: unknown,
    value?: unknown,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.whereHas(relation, query => query.where(column, operator, value))
  }

  orWhereRelation<TRelationPath extends ModelRelationPath<TRelations>>(
    relation: TRelationPath,
    column: RelatedColumnNameForRelationPath<TRelations, TRelationPath>,
    operator: unknown,
    value?: unknown,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.orWhereHas(relation, query => query.where(column, operator, value))
  }

  whereDoesntHaveRelation<TRelationPath extends ModelRelationPath<TRelations>>(
    relation: TRelationPath,
    column: RelatedColumnNameForRelationPath<TRelations, TRelationPath>,
    operator: unknown,
    value?: unknown,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.whereDoesntHave(relation, query => query.where(column, operator, value))
  }

  orWhereDoesntHaveRelation<TRelationPath extends ModelRelationPath<TRelations>>(
    relation: TRelationPath,
    column: RelatedColumnNameForRelationPath<TRelations, TRelationPath>,
    operator: unknown,
    value?: unknown,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.orWhereDoesntHave(relation, query => query.where(column, operator, value))
  }

  hasMorph(relation: ModelRelationPath<TRelations>, types: MorphRelationTypeInput): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyHasMorphFilter(relation, types, false, 'and')
  }

  orHasMorph(relation: ModelRelationPath<TRelations>, types: MorphRelationTypeInput): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyHasMorphFilter(relation, types, false, 'or')
  }

  doesntHaveMorph(relation: ModelRelationPath<TRelations>, types: MorphRelationTypeInput): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyHasMorphFilter(relation, types, true, 'and')
  }

  orDoesntHaveMorph(relation: ModelRelationPath<TRelations>, types: MorphRelationTypeInput): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyHasMorphFilter(relation, types, true, 'or')
  }

  whereHasMorph(relation: ModelRelationPath<TRelations>, types: MorphRelationTypeInput, constraint?: MorphRelationConstraint): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyHasMorphFilter(relation, types, false, 'and', constraint)
  }

  orWhereHasMorph(relation: ModelRelationPath<TRelations>, types: MorphRelationTypeInput, constraint?: MorphRelationConstraint): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyHasMorphFilter(relation, types, false, 'or', constraint)
  }

  whereDoesntHaveMorph(relation: ModelRelationPath<TRelations>, types: MorphRelationTypeInput, constraint?: MorphRelationConstraint): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyHasMorphFilter(relation, types, true, 'and', constraint)
  }

  orWhereDoesntHaveMorph(relation: ModelRelationPath<TRelations>, types: MorphRelationTypeInput, constraint?: MorphRelationConstraint): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyHasMorphFilter(relation, types, true, 'or', constraint)
  }

  whereMorphRelation<TRelationPath extends ModelRelationPath<TRelations>>(
    relation: TRelationPath,
    types: MorphRelationTypeInput,
    column: RelatedColumnNameForRelationPath<TRelations, TRelationPath>,
    operator: unknown,
    value?: unknown,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyMorphRelationFilter(relation, types, column, operator, value, 'and')
  }

  orWhereMorphRelation<TRelationPath extends ModelRelationPath<TRelations>>(
    relation: TRelationPath,
    types: MorphRelationTypeInput,
    column: RelatedColumnNameForRelationPath<TRelations, TRelationPath>,
    operator: unknown,
    value?: unknown,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyMorphRelationFilter(relation, types, column, operator, value, 'or')
  }

  whereMorphDoesntHaveRelation<TRelationPath extends ModelRelationPath<TRelations>>(
    relation: TRelationPath,
    types: MorphRelationTypeInput,
    column: RelatedColumnNameForRelationPath<TRelations, TRelationPath>,
    operator: unknown,
    value?: unknown,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyHasMorphFilter(relation, types, true, 'and', query => query.where(column, operator, value))
  }

  orWhereMorphDoesntHaveRelation<TRelationPath extends ModelRelationPath<TRelations>>(
    relation: TRelationPath,
    types: MorphRelationTypeInput,
    column: RelatedColumnNameForRelationPath<TRelations, TRelationPath>,
    operator: unknown,
    value?: unknown,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyHasMorphFilter(relation, types, true, 'or', query => query.where(column, operator, value))
  }

  whereBelongsTo<TRelated extends TableDefinition, TRelatedRelations extends RelationMap = RelationMap>(
    relatedEntity: Entity<TRelated, TRelatedRelations>,
    relationName?: ModelRelationPath<TRelations>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyBelongsToFilter(relatedEntity, relationName, 'and')
  }

  orWhereBelongsTo<TRelated extends TableDefinition, TRelatedRelations extends RelationMap = RelationMap>(
    relatedEntity: Entity<TRelated, TRelatedRelations>,
    relationName?: ModelRelationPath<TRelations>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyBelongsToFilter(relatedEntity, relationName, 'or')
  }

  whereAttachedTo<TRelated extends TableDefinition, TRelatedRelations extends RelationMap = RelationMap>(
    related: Entity<TRelated, TRelatedRelations> | readonly Entity<TRelated, TRelatedRelations>[],
    relationName?: ModelRelationPath<TRelations>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyAttachedToFilter(related, relationName, 'and')
  }

  orWhereAttachedTo<TRelated extends TableDefinition, TRelatedRelations extends RelationMap = RelationMap>(
    related: Entity<TRelated, TRelatedRelations> | readonly Entity<TRelated, TRelatedRelations>[],
    relationName?: ModelRelationPath<TRelations>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyAttachedToFilter(related, relationName, 'or')
  }

  whereMorphedTo(
    relation: ModelRelationPath<TRelations>,
    target: MorphTypeSelector,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyMorphedToFilter(relation, target, false, 'and')
  }

  orWhereMorphedTo(
    relation: ModelRelationPath<TRelations>,
    target: MorphTypeSelector,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyMorphedToFilter(relation, target, false, 'or')
  }

  whereNotMorphedTo(
    relation: ModelRelationPath<TRelations>,
    target: MorphTypeSelector,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyMorphedToFilter(relation, target, true, 'and')
  }

  orWhereNotMorphedTo(
    relation: ModelRelationPath<TRelations>,
    target: MorphTypeSelector,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyMorphedToFilter(relation, target, true, 'or')
  }

  withWhereHas<TPath extends ModelRelationPath<TRelations>>(
    relation: TPath,
    constraint?: RelationConstraintFor<TRelations, TPath>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded & ResolveEagerLoads<TRelations, readonly [TPath]>, TScopes, TJoinedTables> {
    return (constraint
      ? this.whereHas(relation, constraint).with(relation, constraint)
      : this.whereHas(relation).with(relation)) as ModelQueryBuilder<TTable, TRelations, TLoaded & ResolveEagerLoads<TRelations, readonly [TPath]>, TScopes, TJoinedTables>
  }

  withCount(
    first?: string | RelationNameConstraintRecord<RelationMap>,
    ...rest: readonly ModelRelationName<TRelations>[]
  ): object {
    return this.withAggregateLoads(this.normalizeAggregateLoads('count', first, rest))
  }

  withExists(
    first?: string | RelationNameConstraintRecord<RelationMap>,
    ...rest: readonly ModelRelationName<TRelations>[]
  ): object {
    return this.withAggregateLoads(this.normalizeAggregateLoads('exists', first, rest))
  }

  withAggregate(first: string | RelationNameConstraintRecord<RelationMap>, column: string, aggregate: ModelAggregateLoad['kind']): object {
    if (aggregate !== 'count' && aggregate !== 'exists') {
      return this.withAggregateLoads(this.normalizeAggregateLoads(aggregate, first, [], column))
    }

    if (column !== '*') {
      throw new RelationError(`withAggregate() ${aggregate} loads count related rows; pass '*' as the column instead of "${column}".`)
    }

    return this.withAggregateLoads(this.normalizeAggregateLoads(aggregate, first))
  }

  withSum(first: string | RelationNameConstraintRecord<RelationMap>, column: string, ...rest: readonly ModelRelationName<TRelations>[]): object {
    return this.withAggregateLoads(this.normalizeAggregateLoads('sum', first, rest, column))
  }

  withAvg(first: string | RelationNameConstraintRecord<RelationMap>, column: string, ...rest: readonly ModelRelationName<TRelations>[]): object {
    return this.withAggregateLoads(this.normalizeAggregateLoads('avg', first, rest, column))
  }

  withMin(first: string | RelationNameConstraintRecord<RelationMap>, column: string, ...rest: readonly ModelRelationName<TRelations>[]): object {
    return this.withAggregateLoads(this.normalizeAggregateLoads('min', first, rest, column))
  }

  withMax(first: string | RelationNameConstraintRecord<RelationMap>, column: string, ...rest: readonly ModelRelationName<TRelations>[]): object {
    return this.withAggregateLoads(this.normalizeAggregateLoads('max', first, rest, column))
  }

  toSQL() {
    return this.getModelRowsQuery().toSQL()
  }

  toRawSql(): string {
    return this.getModelRowsQuery().toRawSql()
  }

  debug() {
    return this.getModelRowsQuery().debug()
  }

  dump(): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    this.getModelRowsQuery().dump()
    return this.asScopedBuilder()
  }

  cache(
    config: QueryCacheTtlInput | QueryCacheConfig,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.cloneWithValues([config], (rows, config) => rows.cache(config))
  }

  async get(): Promise<
    ModelCollection<TTable, TRelations, EntityWithLoaded<TTable, TRelations, TLoaded>, TScopes>
  > {
    const rows = await this.getModelRowsQuery().get<ModelRecord<TTable>>()
    const collection = await this.hydrateRows(rows)
    return collection
  }

  private async hydrateRows(
    rows: readonly ModelRecord<TTable>[],
  ): Promise<ModelCollection<TTable, TRelations, EntityWithLoaded<TTable, TRelations, TLoaded>, TScopes>> {
    const hasQueryCasts = Object.keys(this.queryCasts).length > 0
    const entities = await Promise.all(
      rows.map(row => {
        const attributes = this.#ownerRelation?.extract ? { ...row } : row
        const pivot = this.#ownerRelation?.extract?.(attributes)
        const retrieved = hasQueryCasts
          ? this.repository.retrieveWithCasts(attributes, this.queryCasts)
          : this.repository.retrieve(attributes)
        if (!pivot) return retrieved
        return retrieved.then(entity => {
          entity.setRelation(pivot[0], pivot[1])
          return entity
        })
      }),
    ) as unknown as Entity<TTable, TRelations>[]
    this.repository.attachCollection(entities)
    await this.repository.loadRelations(entities, this.eagerLoads)
    await this.repository.loadRelationAggregates(entities, this.aggregateLoads)
    return this.repository.createCollection(entities as EntityWithLoaded<TTable, TRelations, TLoaded>[]) as
      ModelCollection<TTable, TRelations, EntityWithLoaded<TTable, TRelations, TLoaded>, TScopes>
  }

  async getJson(): Promise<SerializedEntityWithLoaded<TTable, TLoaded>[]> {
    const rows = await this.getModelRowsQuery().get<ModelRecord<TTable>>()
    const collection = await this.hydrateRows(rows)
    const data = collection.toJSON() as SerializedEntityWithLoaded<TTable, TLoaded>[]
    return data
  }

  async first(): Promise<EntityWithLoaded<TTable, TRelations, TLoaded> | undefined> {
    const query = this.limit(1)
    const collection = await query.get()
    const entity = collection[0]
    return entity
  }

  async firstJson(): Promise<SerializedEntityWithLoaded<TTable, TLoaded> | undefined> {
    const query = this.limit(1)
    const collection = await query.get()
    const data = collection[0]?.toJSON() as SerializedEntityWithLoaded<TTable, TLoaded> | undefined
    return data
  }

  async sole(): Promise<EntityWithLoaded<TTable, TRelations, TLoaded>> {
    const query = this.limit(2)
    const collection = await query.get()
    if (collection.length === 0) {
      throw new ModelNotFoundException(this.repository.definition.name, `${this.repository.definition.name} query expected exactly one result but found 0.`)
    }
    if (collection.length !== 1) {
      throw new HydrationError(`${this.repository.definition.name} query expected exactly one result but found ${collection.length}.`)
    }

    const entity = collection[0]!
    return entity
  }

  async soleJson(): Promise<SerializedEntityWithLoaded<TTable, TLoaded>> {
    const query = this.limit(2)
    const collection = await query.get()
    if (collection.length === 0) {
      throw new ModelNotFoundException(this.repository.definition.name, `${this.repository.definition.name} query expected exactly one result but found 0.`)
    }
    if (collection.length !== 1) {
      throw new HydrationError(`${this.repository.definition.name} query expected exactly one result but found ${collection.length}.`)
    }

    const data = collection[0]!.toJSON() as SerializedEntityWithLoaded<TTable, TLoaded>
    return data
  }

  async paginate(
    perPage = 15,
    page = 1,
    options: PaginationOptions = {},
  ): Promise<PaginatedResult<EntityWithLoaded<TTable, TRelations, TLoaded>>> {
    assertPositiveInteger(perPage, 'Per-page value', message => new HydrationError(message))
    assertPositiveInteger(page, 'Page', message => new HydrationError(message))
    normalizePaginationParameterName(options.pageName, 'page', message => new HydrationError(message))
    const { page: pagination, collection } = await this.paginatedPage(perPage, page, options)
    const result = createPaginator(collection, pagination.meta)
    return result
  }

  async paginateJson(
    perPage = 15,
    page = 1,
    options: PaginationOptions = {},
  ): Promise<{ data: readonly SerializedEntityWithLoaded<TTable, TLoaded>[], meta: PaginationMeta }> {
    assertPositiveInteger(perPage, 'Per-page value', message => new HydrationError(message))
    assertPositiveInteger(page, 'Page', message => new HydrationError(message))
    normalizePaginationParameterName(options.pageName, 'page', message => new HydrationError(message))
    const { page: pagination, collection } = await this.paginatedPage(perPage, page, options)
    const data = collection.toJSON() as SerializedEntityWithLoaded<TTable, TLoaded>[]
    const result = createPaginator(data, pagination.meta).toJSON()
    return result
  }

  private async paginatedPage(perPage: number, pageNumber: number, options: PaginationOptions) {
    const page = await this.getModelRowsQuery().paginate<ModelRecord<TTable>>(perPage, pageNumber, options)
    const collection = await this.hydrateRows(page.data)
    return { page, collection }
  }

  async simplePaginate(
    perPage = 15,
    page = 1,
    options: PaginationOptions = {},
  ): Promise<SimplePaginatedResult<EntityWithLoaded<TTable, TRelations, TLoaded>>> {
    assertPositiveInteger(perPage, 'Per-page value', message => new HydrationError(message))
    assertPositiveInteger(page, 'Page', message => new HydrationError(message))
    normalizePaginationParameterName(options.pageName, 'page', message => new HydrationError(message))
    const { page: pagination, collection } = await this.simplePaginatedPage(perPage, page, options)
    const result = createSimplePaginator(collection, pagination.meta)
    return result
  }

  async simplePaginateJson(
    perPage = 15,
    page = 1,
    options: PaginationOptions = {},
  ): Promise<{ data: readonly SerializedEntityWithLoaded<TTable, TLoaded>[], meta: SimplePaginationMeta }> {
    assertPositiveInteger(perPage, 'Per-page value', message => new HydrationError(message))
    assertPositiveInteger(page, 'Page', message => new HydrationError(message))
    normalizePaginationParameterName(options.pageName, 'page', message => new HydrationError(message))
    const { page: pagination, collection } = await this.simplePaginatedPage(perPage, page, options)
    const data = collection.toJSON() as SerializedEntityWithLoaded<TTable, TLoaded>[]
    const result = createSimplePaginator(data, pagination.meta).toJSON()
    return result
  }

  private async simplePaginatedPage(perPage: number, pageNumber: number, options: PaginationOptions) {
    const page = await this.getModelRowsQuery().simplePaginate<ModelRecord<TTable>>(perPage, pageNumber, options)
    const collection = await this.hydrateRows(page.data)
    return { page, collection }
  }

  async cursorPaginate(
    perPage = 15,
    cursor: string | null = null,
    options: CursorPaginationOptions = {},
  ): Promise<CursorPaginatedResult<EntityWithLoaded<TTable, TRelations, TLoaded>>> {
    const { page, collection } = await this.cursorPage(perPage, cursor, options)
    const result = createCursorPaginator(collection, page)
    return result
  }

  async cursorPaginateJson(
    perPage = 15,
    cursor: string | null = null,
    options: CursorPaginationOptions = {},
  ): Promise<{
    data: readonly SerializedEntityWithLoaded<TTable, TLoaded>[]
    perPage: number
    cursorName: string
    nextCursor: string | null
    prevCursor: string | null
  }> {
    const { page, collection } = await this.cursorPage(perPage, cursor, options)
    const data = collection.toJSON() as SerializedEntityWithLoaded<TTable, TLoaded>[]
    const result = createCursorPaginator(data, page).toJSON()
    return result
  }

  private async cursorPage(perPage: number, cursor: string | null, options: CursorPaginationOptions, hiddenColumns: readonly string[] = []) {
    assertPositiveInteger(perPage, 'Per-page value', message => new HydrationError(message))
    resolveCursorPaginationOptions(options, message => new HydrationError(message))
    await this.repository.resolveTableIdentity()
    const linkKeys = this.#ownerRelation?.linkCursorKeys
    if (linkKeys?.length === 0) throw new RelationError('Cursor pagination requires a unique, non-null key on the linking table.')
    let ordered = this.tableQuery.getPlan().orderBy.length === 0
      ? this.orderBy(this.repository.definition.primaryKey as never)
      : this
    for (const key of linkKeys ?? []) {
      if (!ordered.tableQuery.getPlan().orderBy.some(order => order.kind === 'column' && order.column === key)) ordered = ordered.orderBy(key as never)
    }
    const { query, cursorColumns } = ordered.selectJoinedCursorColumns()
    const page = await query.getModelRowsQuery().cursorPaginate<ModelRecord<TTable>>(perPage, cursor, options)
    const strippedColumns = [...hiddenColumns, ...cursorColumns]
    const rows = strippedColumns.length === 0 ? page.data : page.data.map(row => {
      const attributes = { ...row }
      for (const column of strippedColumns) delete attributes[column]
      return attributes
    })
    const collection = await this.hydrateRows(rows)
    return { page, collection }
  }

  async chunk(
    size: number,
    callback: (rows: readonly EntityWithLoaded<TTable, TRelations, TLoaded>[], page: number) => unknown | Promise<unknown>,
  ): Promise<void> {
    assertPositiveInteger(size, 'Chunk size', message => new HydrationError(message))
    await this.repository.resolveTableIdentity()

    let page = 1
    for await (const rows of queryBatches(this.getModelRowsQuery(), size, {
      primaryKey: this.repository.definition.primaryKey,
    }, (rows: readonly ModelRecord<TTable>[]) => this.hydrateTraversalRows(rows))) {
      if (await callback(rows, page) === false) return
      page += 1
    }
  }

  async chunkById(
    size: number,
    callback: (rows: readonly EntityWithLoaded<TTable, TRelations, TLoaded>[], page: number) => unknown | Promise<unknown>,
    column?: ModelAttributeKey<TTable>,
  ): Promise<void> {
    assertPositiveInteger(size, 'Chunk size', message => new HydrationError(message))

    return this.chunkIds(size, callback, column, 'asc')
  }

  async chunkByIdDesc(
    size: number,
    callback: (rows: readonly EntityWithLoaded<TTable, TRelations, TLoaded>[], page: number) => unknown | Promise<unknown>,
    column?: ModelAttributeKey<TTable>,
  ): Promise<void> {
    assertPositiveInteger(size, 'Chunk size', message => new HydrationError(message))
    return this.chunkIds(size, callback, column, 'desc')
  }

  private async chunkIds(
    size: number,
    callback: (rows: readonly EntityWithLoaded<TTable, TRelations, TLoaded>[], page: number) => unknown | Promise<unknown>,
    column: ModelAttributeKey<TTable> | undefined,
    direction: 'asc' | 'desc',
  ): Promise<void> {
    let page = 1
    for await (const rows of this.idBatches(size, column, direction)) {
      if (await callback(rows, page) === false) return
      page += 1
    }
  }

  private async* idBatches(size: number, column: ModelAttributeKey<TTable> | undefined, direction: 'asc' | 'desc') {
    await this.repository.resolveTableIdentity()
    yield* queryBatches(this.getModelRowsQuery(), size, {
      column: column ?? this.repository.definition.primaryKey,
      direction,
      fallbackOrder: direction === 'asc' ? 'database' : 'rows',
      primaryKey: this.repository.definition.primaryKey,
    }, (rows: readonly ModelRecord<TTable>[]) => this.hydrateTraversalRows(rows))
  }

  async each(
    callback: (entity: EntityWithLoaded<TTable, TRelations, TLoaded>, index: number) => unknown | Promise<unknown>,
    count = 1000,
  ): Promise<void> {
    await this.chunk(count, rows => visitRows(rows, callback))
  }

  async eachById(
    callback: (entity: EntityWithLoaded<TTable, TRelations, TLoaded>, index: number) => unknown | Promise<unknown>,
    count = 1000,
    column?: ModelAttributeKey<TTable>,
  ): Promise<void> {
    await this.chunkById(count, rows => visitRows(rows, callback), column)
  }

  async* lazyById(
    size = 1000,
    column?: ModelAttributeKey<TTable>,
  ): AsyncGenerator<EntityWithLoaded<TTable, TRelations, TLoaded>, void, unknown> {
    assertPositiveInteger(size, 'Chunk size', message => new HydrationError(message))
    for await (const rows of this.idBatches(size, column, 'asc')) {
      yield* rows
    }
  }

  async* lazyByIdDesc(
    size = 1000,
    column?: ModelAttributeKey<TTable>,
  ): AsyncGenerator<EntityWithLoaded<TTable, TRelations, TLoaded>, void, unknown> {
    assertPositiveInteger(size, 'Chunk size', message => new HydrationError(message))
    for await (const rows of this.idBatches(size, column, 'desc')) {
      yield* rows
    }
  }

  private async hydrateTraversalRows(rows: readonly ModelRecord<TTable>[]) {
    const collection = await this.hydrateRows(rows)
    return collection
  }

  async* lazy(size = 1000): AsyncGenerator<EntityWithLoaded<TTable, TRelations, TLoaded>, void, unknown> {
    assertPositiveInteger(size, 'Chunk size', message => new HydrationError(message))
    await this.repository.resolveTableIdentity()

    for await (const rows of queryBatches(this.getModelRowsQuery(), size, {
      primaryKey: this.repository.definition.primaryKey,
    }, (rows: readonly ModelRecord<TTable>[]) => this.hydrateTraversalRows(rows))) {
      yield* rows
    }
  }

  async* cursor(): AsyncGenerator<EntityWithLoaded<TTable, TRelations, TLoaded>, void, unknown> {
    yield* this.lazy()
  }

  async count(): Promise<number> {
    return this.getTableQueryBuilder().count()
  }

  async exists(): Promise<boolean> {
    return this.getTableQueryBuilder().exists()
  }

  async doesntExist(): Promise<boolean> {
    return this.getTableQueryBuilder().doesntExist()
  }

  async existsOr<TResult>(callback: () => TResult | Promise<TResult>): Promise<true | TResult> {
    return this.getTableQueryBuilder().existsOr(callback)
  }

  async doesntExistOr<TResult>(callback: () => TResult | Promise<TResult>): Promise<true | TResult> {
    return this.getTableQueryBuilder().doesntExistOr(callback)
  }

  async implode<TColumn extends ModelAttributeKey<TTable>>(column: TColumn, glue = ''): Promise<string> {
    return (await this.pluck(column)).join(glue)
  }

  async pluck<TColumn extends ModelAttributeKey<TTable>>(column: TColumn): Promise<Array<ModelRecord<TTable>[TColumn]>> {
    const plan = this.tableQuery.getPlan()
    const query = plan.distinct && plan.selections.length === 0
      ? this.clone(rows => rows.select(column))
      : this
    const collection = await query.get()
    const result = collection.map(entity => entity.get(column)) as Array<ModelRecord<TTable>[TColumn]>
    return result
  }

  async value<TColumn extends ModelAttributeKey<TTable>>(column: TColumn): Promise<ModelRecord<TTable>[TColumn] | undefined> {
    const entity = await this.first()
    const value = entity?.get(column)
    return value
  }

  async valueOrFail<TColumn extends ModelAttributeKey<TTable>>(column: TColumn): Promise<ModelRecord<TTable>[TColumn]> {
    const entity = await this.first()
    if (!entity) {
      throw new ModelNotFoundException(this.repository.definition.name, `${this.repository.definition.name} query returned no value for column "${column}".`)
    }

    const value = entity.get(column as never)
    if (typeof value === 'undefined') {
      throw new HydrationError(`${this.repository.definition.name} query returned no value for column "${column}".`)
    }
    return value
  }

  async soleValue<TColumn extends ModelAttributeKey<TTable>>(column: TColumn): Promise<ModelRecord<TTable>[TColumn]> {
    const entity = await this.sole()
    const value = entity.get(column as never)
    if (typeof value === 'undefined') {
      throw new HydrationError(`${this.repository.definition.name} query returned no value for column "${column}".`)
    }
    return value
  }

  async sum(requestedColumn: ModelAggregateColumn<TTable, TJoinedTables>): Promise<number> {
    const { query, column } = this.resolveAggregateTarget(requestedColumn)
    if (query !== this) return query.sum(column as never)
    const entities = await this.get()
    if (entities.length === 0) {
      return 0
    }

    const result = this.extractNumericValues(entities, column, 'sum').reduce((sum, value) => sum + value, 0)
    return result
  }

  average(column: ModelAggregateColumn<TTable, TJoinedTables>): Promise<number | null> {
    return this.avg(column)
  }

  async avg(requestedColumn: ModelAggregateColumn<TTable, TJoinedTables>): Promise<number | null> {
    const { query, column } = this.resolveAggregateTarget(requestedColumn)
    if (query !== this) return query.avg(column as never)
    const entities = await this.get()
    if (entities.length === 0) {
      return null
    }

    const values = this.extractNumericValues(entities, column, 'avg')
    const sum = values.reduce((total, value) => total + value, 0)
    const result = values.length > 0 ? sum / values.length : null
    return result
  }

  async min(requestedColumn: ModelAggregateColumn<TTable, TJoinedTables>): Promise<number | null> {
    const { query, column } = this.resolveAggregateTarget(requestedColumn)
    if (query !== this) return query.min(column as never)
    const entities = await this.get()
    if (entities.length === 0) {
      return null
    }

    const values = this.extractNumericValues(entities, column, 'min')
    const result = values.length > 0 ? Math.min(...values) : null
    return result
  }

  async max(requestedColumn: ModelAggregateColumn<TTable, TJoinedTables>): Promise<number | null> {
    const { query, column } = this.resolveAggregateTarget(requestedColumn)
    if (query !== this) return query.max(column as never)
    const entities = await this.get()
    if (entities.length === 0) {
      return null
    }

    const values = this.extractNumericValues(entities, column, 'max')
    const result = values.length > 0 ? Math.max(...values) : null
    return result
  }

  async firstOrFail(): Promise<EntityWithLoaded<TTable, TRelations, TLoaded>> {
    const entity = await this.first()
    if (!entity) {
      throw new ModelNotFoundException(this.repository.definition.name)
    }

    return entity
  }

  async findOr<TResult>(value: unknown, callback: () => TResult | Promise<TResult>): Promise<EntityWithLoaded<TTable, TRelations, TLoaded> | TResult> {
    return await this.find(value) ?? callback()
  }

  async firstOr<TResult>(callback: () => TResult | Promise<TResult>): Promise<EntityWithLoaded<TTable, TRelations, TLoaded> | TResult> {
    return await this.first() ?? callback()
  }

  async findOrNew(value: unknown): Promise<EntityWithLoaded<TTable, TRelations, TLoaded> | Entity<TTable, TRelations>> {
    return await this.find(value) ?? this.repository.make() as Entity<TTable, TRelations>
  }

  async find(value: unknown, column?: string): Promise<EntityWithLoaded<TTable, TRelations, TLoaded> | undefined> {
    if (column === undefined) await this.repository.resolveTableIdentity()
    return this.where(column as ModelColumnName<TTable> ?? this.qualifiedKeyName(), value).first()
  }

  async findOrFail(value: unknown, column?: string): Promise<EntityWithLoaded<TTable, TRelations, TLoaded>> {
    const entity = await this.find(value, column)
    if (!entity) {
      const key = typeof column === 'undefined' ? this.repository.definition.primaryKey : column
      throw new ModelNotFoundException(this.repository.definition.name, `${this.repository.definition.name} record not found for key "${String(value)}" via "${key}".`)
    }

    return entity
  }

  async findOrFailJson(value: unknown, column?: string): Promise<SerializedEntityWithLoaded<TTable, TLoaded>> {
    return (await this.findOrFail(value, column)).toJSON() as SerializedEntityWithLoaded<TTable, TLoaded>
  }

  async update(values: ModelUpdatePayload<TTable>): Promise<DriverExecutionResult> {
    await this.repository.loadGuardableColumns()
    return this.getTableQueryBuilder().update(this.repository.withWriteTimestamps(this.repository.sanitizeWritePayload(values, 'update'), 'update'))
  }

  async updateJson(
    columnPath: ModelWritableJsonColumnPath<TTable>,
    value: unknown,
  ): Promise<DriverExecutionResult> {
    await this.repository.loadGuardableColumns()
    return this.getTableQueryBuilder().update(this.repository.withWriteTimestamps(this.repository.sanitizeWritePayload({ [columnPath]: value } as Record<string, unknown>, 'update'), 'update'))
  }

  async increment(
    column: ModelArithmeticColumnName<TTable>,
    amount = 1,
    extraValues: ModelUpdatePayload<TTable> = {},
  ): Promise<DriverExecutionResult> {
    this.repository.assertWriteTargets([column])
    await this.repository.loadGuardableColumns()
    return this.getTableQueryBuilder().increment(
      column,
      amount,
      this.repository.withWriteTimestamps(this.repository.sanitizeWritePayload(extraValues, 'update'), 'update'),
    )
  }

  async decrement(
    column: ModelArithmeticColumnName<TTable>,
    amount = 1,
    extraValues: ModelUpdatePayload<TTable> = {},
  ): Promise<DriverExecutionResult> {
    this.repository.assertWriteTargets([column])
    await this.repository.loadGuardableColumns()
    return this.getTableQueryBuilder().decrement(
      column,
      amount,
      this.repository.withWriteTimestamps(this.repository.sanitizeWritePayload(extraValues, 'update'), 'update'),
    )
  }

  async incrementEach(
    columns: Partial<Record<ModelArithmeticColumnName<TTable>, number>>,
    extraValues: ModelUpdatePayload<TTable> = {},
  ): Promise<DriverExecutionResult> {
    this.repository.assertWriteTargets(Object.keys(columns))
    await this.repository.loadGuardableColumns()
    return this.getTableQueryBuilder().incrementEach(
      columns as Readonly<Record<string, number>>,
      this.repository.withWriteTimestamps(this.repository.sanitizeWritePayload(extraValues, 'update'), 'update'),
    )
  }

  async decrementEach(
    columns: Partial<Record<ModelArithmeticColumnName<TTable>, number>>,
    extraValues: ModelUpdatePayload<TTable> = {},
  ): Promise<DriverExecutionResult> {
    this.repository.assertWriteTargets(Object.keys(columns))
    await this.repository.loadGuardableColumns()
    return this.getTableQueryBuilder().decrementEach(
      columns as Readonly<Record<string, number>>,
      this.repository.withWriteTimestamps(this.repository.sanitizeWritePayload(extraValues, 'update'), 'update'),
    )
  }

  async insertUsing<TSubTable extends TableDefinition>(
    columns: readonly ModelWritableAttributeKey<TTable>[],
    query: SubqueryBuilder<TSubTable>,
  ): Promise<DriverExecutionResult> {
    this.repository.assertWriteTargets(columns)
    return this.getTableQueryBuilder().insertUsing(columns as never, this.normalizeExistsSubquery(query))
  }

  async insertOrIgnoreUsing<TSubTable extends TableDefinition>(
    columns: readonly ModelWritableAttributeKey<TTable>[],
    query: SubqueryBuilder<TSubTable>,
  ): Promise<DriverExecutionResult> {
    this.repository.assertWriteTargets(columns)
    return this.getTableQueryBuilder().insertOrIgnoreUsing(columns as never, this.normalizeExistsSubquery(query))
  }

  async truncate(): Promise<void> {
    await this.getTableQueryBuilder().truncate()
  }

  async upsert(
    values: ModelInsertPayload<TTable> | readonly ModelInsertPayload<TTable>[],
    uniqueBy: readonly ModelColumnName<TTable>[],
    requestedUpdateColumns: readonly ModelWritableColumnName<TTable>[] = [],
  ): Promise<DriverExecutionResult> {
    const { source } = this.tableQuery.getPlan()
    const updateColumns = requestedUpdateColumns.map(column => (resolveSourceColumnName(source, column) ?? column) as ModelWritableColumnName<TTable>)
    await this.repository.loadGuardableColumns()
    this.repository.assertUpsertUpdateColumns(updateColumns)
    const plan = this.tableQuery.getPlan()
    const acceptsPrimaryKey = this.scopePredicates.length === 0
      && this.softDeleteMode !== 'only'
      && plan.predicates.length === 0
      && plan.joins.length === 0
      && plan.having.length === 0
      && plan.groupBy.length === 0
      && plan.unions.length === 0
      && plan.limit === undefined
      && plan.offset === undefined
    const timestamp = new Date().toISOString()
    const rows = (Array.isArray(values) ? values : [values]).map(value => (
      this.repository.withWriteTimestamps(this.repository.sanitizeUpsertRow(value, acceptsPrimaryKey), 'create', timestamp)
    ))
    const { updatedAtColumn } = this.repository.definition
    const timestampedUpdateColumns = updatedAtColumn && updateColumns.length > 0 && !updateColumns.includes(updatedAtColumn as ModelWritableColumnName<TTable>)
      ? [...updateColumns, updatedAtColumn as ModelWritableColumnName<TTable>]
      : updateColumns
    return this.tableQuery.upsert(rows, uniqueBy, timestampedUpdateColumns)
  }

  async delete(): Promise<DriverExecutionResult> {
    const deletedAtColumn = this.repository.getDeletedAtColumn()
    if (deletedAtColumn) {
      return this.withoutTrashed().getTableQueryBuilder().update(this.repository.softDeleteWrite(deletedAtColumn))
    }

    return this.getTableQueryBuilder().delete()
  }

  withTrashed(): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows, 'with')
  }

  onlyTrashed(): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows, 'only')
  }

  withoutTrashed(): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.clone(rows => rows, 'without')
  }

  async restore(): Promise<number> {
    const entities = await this.get()
    for (const entity of entities) {
      await entity.restore()
    }
    return entities.length
  }

  async forceDelete(): Promise<number> {
    const entities = await this.withTrashed().get()
    for (const entity of entities) {
      await entity.forceDelete()
    }
    return entities.length
  }

  private asScopedBuilder(): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this as ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  }

  private resolveBuilder(result: unknown): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return result instanceof ModelQueryBuilderBase ? result as ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> : this.asScopedBuilder()
  }

  private cloneWithValues<const TValues extends readonly unknown[]>(
    values: TValues,
    transform: (table: TableQueryBuilder<TTable, Record<string, unknown>>, ...values: TValues) => TableQueryBuilder<TTable, Record<string, unknown>>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    const snapshot = this.#captureReplayValues || this.#rebuildWithoutScopes ? snapshotAttributes({ values }).values : values
    return this.clone(rows => transform(rows, ...snapshot))
  }

  private clone(transform: (table: TableQueryBuilder<TTable, Record<string, unknown>>) => TableQueryBuilder<TTable, Record<string, unknown>>, softDeleteMode?: 'with' | 'without' | 'only'): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    const query = new ModelQueryBuilderBase<TTable, TRelations, TLoaded, TScopes, TJoinedTables>(
      this.repository,
      transform(this.tableQuery),
      this.eagerLoads,
      this.relationFilters,
      this.aggregateLoads,
      this.queryCasts,
      this.scopePredicates,
      softDeleteMode ?? this.softDeleteMode,
      this.#ownerRelation,
    ) as ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
    const previousAlias = this.tableQuery.getPlan().source.alias
    return this.#remember(query, previous => previous.clone(rows => {
      const transformed = transform(rows)
      return previousAlias && previousAlias !== rows.getPlan().source.alias
        ? requalifyTableSource(transformed, previousAlias)
        : transformed
    }, softDeleteMode))
  }

  #remember(
    query: ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>,
    operation: (previous: ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>) => ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    query.#captureReplayValues = this.#captureReplayValues
    query.#globalScopeNames = this.#globalScopeNames
    const rebuild = this.#rebuildWithoutScopes
    if (rebuild) {
      query.#rebuildWithoutScopes = names => operation(rebuild(names))
    }
    return query
  }

  [applyNamedGlobalScope](name: string, scope: (query: ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>) => ModelQueryBuilder<TTable, TRelations, TLoaded>): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    const query = this.applyGlobalScope(scope)
    query.#globalScopeNames = new Set([...this.#globalScopeNames ?? [], name])
    query.#rebuildWithoutScopes = names => {
      const previous = this.#rebuildWithoutScopes?.(names) ?? this.asScopedBuilder()
      return names.has(name) ? previous : previous[applyNamedGlobalScope](name, scope)
    }
    return query
  }

  private normalizeWhereInValues<TSubTable extends TableDefinition>(
    values: readonly unknown[] | SubqueryBuilder<TSubTable>,
  ): readonly unknown[] | TableQueryBuilder<TableDefinition, Record<string, unknown>> {
    return Array.isArray(values) ? values : this.normalizeExistsSubquery(values as SubqueryBuilder<TSubTable>)
  }

  private normalizeExistsSubquery<TSubTable extends TableDefinition>(
    subquery: SubqueryBuilder<TSubTable>,
  ): TableQueryBuilder<TableDefinition, Record<string, unknown>> {
    return subquery instanceof ModelQueryBuilderBase
      ? subquery.getTableQueryBuilder()
      : subquery
  }

  private withRelationFilter(filter: RelationFilter): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    const constraint = filter.constraint
    const applied = this.repository.applyRelationExistenceFilter(this.tableQuery.withPredicates([]), {
      ...filter,
      constraint: constraint && (query => {
        query.#captureReplayValues = true
        return constraint(query)
      }),
    })
    const predicates = applied.getPlan().predicates
    return this.clone(rows => this.replayNestedPredicates(rows, predicates))
  }

  private withAggregateLoads(specs: readonly ModelAggregateLoad[]): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    const merged = new Map<string, ModelAggregateLoad>()

    for (const load of [...this.aggregateLoads, ...specs]) {
      const key = `${load.kind}:${load.relation}:${load.column ?? ''}:${load.alias ?? ''}`
      merged.delete(key)
      merged.set(key, load)
    }

    return this.#remember(new ModelQueryBuilderBase<TTable, TRelations, TLoaded, TScopes, TJoinedTables>(
      this.repository,
      this.tableQuery,
      this.eagerLoads,
      this.relationFilters,
      Object.freeze([...merged.values()]),
      this.queryCasts,
      this.scopePredicates,
      this.softDeleteMode,
      this.#ownerRelation,
    ) as ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables>, query => query.withAggregateLoads(specs))
  }

  private normalizeEagerLoads(
    first: ModelRelationPath<TRelations> | RelationConstraintRecord<TRelations> | readonly ModelRelationPath<TRelations>[],
    second?: ModelRelationPath<TRelations> | RelationConstraint,
    rest: readonly ModelRelationPath<TRelations>[] = [],
  ): readonly EagerLoad[] {
    if (Array.isArray(first)) {
      return first.map((relation) => ({ relation }))
    }

    if (typeof first === 'string') {
      if (typeof second === 'function') {
        return [{ relation: first, constraint: second }]
      }

      const additional = typeof second === 'string' ? [second, ...rest] : [...rest]
      return [first, ...additional].map(relation => ({ relation }))
    }

    return Object.entries(first).map(([relation, constraint]) => ({
      relation,
      constraint,
    }))
  }

  private mergeEagerLoads(specs: readonly EagerLoad[]): readonly EagerLoad[] {
    const merged = new Map<string, EagerLoad>()

    for (const load of [...this.eagerLoads, ...specs]) {
      merged.set(load.relation, load)
    }

    return Object.freeze([...merged.values()])
  }

  private normalizeAggregateLoads(
    kind: ModelAggregateLoad['kind'],
    first: string | RelationNameConstraintRecord<RelationMap> | undefined,
    rest: readonly ModelRelationName<TRelations>[] = [],
    column?: string,
  ): readonly ModelAggregateLoad[] {
    if (first === undefined) {
      return []
    }
    const normalize = (relation: string, constraint?: RelationConstraint): ModelAggregateLoad => ({
      ...this.parseAggregateRelation(relation),
      kind,
      column,
      constraint,
    })
    return typeof first === 'string'
      ? [first, ...rest].map(relation => normalize(relation))
      : Object.entries(first).map(([relation, constraint]) => normalize(relation, constraint))
  }

  private normalizeMorphTypes(
    input: MorphRelationTypeInput,
  ): readonly string[] {
    const values = Array.isArray(input) ? input : [input]
    const labels = values.map((value) => {
      if (typeof value === 'string') {
        const normalized = value.trim()
        if (!normalized) {
          throw new HydrationError('Morph type labels cannot be empty.')
        }
        if (!resolveMorphSelector(normalized)) {
          throw new RelationError(`Unknown morph type selector "${normalized}" on model "${this.repository.definition.name}".`)
        }
        return normalized
      }

      const morphClass = value?.definition?.morphClass
      if (typeof morphClass !== 'string' || morphClass.trim().length === 0) {
        throw new RelationError(`Morph type selectors on model "${this.repository.definition.name}" must be strings or model references.`)
      }

      return morphClass.trim()
    })

    return Object.freeze([...new Set(labels)])
  }

  private applyMorphedToFilter(
    relationName: ModelRelationPath<TRelations>,
    target: MorphTypeSelector,
    negate: boolean,
    boolean: 'and' | 'or',
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    this.assertMorphToRelation(relationName)

    if (target === null) {
      return this.withRelationFilter({
        relation: relationName,
        negate: !negate,
        boolean,
      })
    }

    const { morphTypes, constraint } = this.normalizeMorphedToTarget(target)
    return this.withRelationFilter({
      relation: relationName,
      negate,
      boolean,
      morphTypes,
      constraint,
    })
  }

  private applyMorphRelationFilter<TRelationPath extends ModelRelationPath<TRelations>>(
    relation: TRelationPath,
    types: MorphRelationTypeInput,
    column: RelatedColumnNameForRelationPath<TRelations, TRelationPath>,
    operator: unknown,
    value: unknown,
    boolean: 'and' | 'or',
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    return this.applyHasMorphFilter(relation, types, false, boolean, query => query.where(column, operator, value))
  }

  private morphClassOf(query: ModelQueryBuilder<TableDefinition>): string {
    if (!(query instanceof ModelQueryBuilderBase)) {
      throw new RelationError('Morph relation constraints require a model query builder.')
    }

    return query.repository.definition.morphClass
  }

  private applyHasMorphFilter(
    relation: ModelRelationPath<TRelations>,
    types: MorphRelationTypeInput,
    negate: boolean,
    boolean: 'and' | 'or',
    constraint?: MorphRelationConstraint,
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    this.assertMorphToRelation(relation)
    return this.withRelationFilter({
      relation,
      negate,
      boolean,
      morphTypes: this.normalizeMorphTypes(types),
      constraint: constraint && (query => constraint(query, this.morphClassOf(query))),
    })
  }

  private normalizeMorphedToTarget(target: Exclude<MorphTypeSelector, null>): {
    readonly morphTypes: readonly string[]
    readonly constraint?: RelationConstraint
  } {
    if (typeof target === 'object' && target !== null && 'definition' in target && target.definition) {
      return {
        morphTypes: this.getMorphTargetLabels(target.definition),
      }
    }

    if (this.isMorphEntityTarget(target)) {
      if (!target.exists()) {
        throw new HydrationError('whereMorphedTo targets must be persisted entities.')
      }

      const repository = target.getRepository()
      const primaryKey = repository.definition.primaryKey
      const primaryValue = target.get(primaryKey as never)

      if (primaryValue === null || typeof primaryValue === 'undefined') {
        throw new HydrationError('whereMorphedTo targets must have a defined primary key value.')
      }

      return {
        morphTypes: this.getMorphTargetLabels(repository.definition),
        constraint: query => query.where(primaryKey, primaryValue),
      }
    }

    return {
      morphTypes: this.normalizeMorphTypes(target),
    }
  }

  private isMorphEntityTarget(target: Exclude<MorphTypeSelector, null>): target is MorphEntityTarget {
    return typeof target === 'object'
      && target !== null
      && 'exists' in target
      && typeof target.exists === 'function'
      && !('definition' in target)
      && 'getRepository' in target
      && typeof target.getRepository === 'function'
      && 'get' in target
      && typeof target.get === 'function'
  }

  private getMorphTargetLabels(definition: {
    morphClass?: string
    name?: string
    table?: {
      tableName?: string
    }
  }): readonly string[] {
    const labels = [
      definition.morphClass,
      definition.name,
      definition.table?.tableName,
    ]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map(value => value.trim())

    if (labels.length === 0) {
      throw new RelationError(`Morph type selectors on model "${this.repository.definition.name}" must be strings or model references.`)
    }

    return Object.freeze([...new Set(labels)])
  }

  private assertMorphToRelation(relationName: ModelRelationPath<TRelations>): void {
    const relation = this.repository.getRelationDefinition(relationName)
    if (relation.kind !== 'morphTo') {
      throw new RelationError(`Relation "${relationName}" on model "${this.repository.definition.name}" does not support morph relation queries.`)
    }
  }

  private parseAggregateRelation(spec: string): { relation: string, alias?: string } {
    const [relationPart, aliasPart] = spec.split(/\s+as\s+/i)
    const relation = relationPart?.trim()
    const alias = aliasPart?.trim()

    if (!relation) {
      throw new HydrationError('Aggregate relation names cannot be empty.')
    }

    if (typeof aliasPart !== 'undefined' && !alias) {
      throw new HydrationError('Aggregate relation aliases cannot be empty.')
    }

    return alias ? { relation, alias } : { relation }
  }

  private resolveBelongsToRelation<TRelated extends TableDefinition, TRelatedRelations extends RelationMap = RelationMap>(
    relatedEntity: Entity<TRelated, TRelatedRelations>,
    relationName?: ModelRelationPath<TRelations>,
  ): Extract<ReturnType<ModelRepository<TTable>['getRelationDefinition']>, { kind: 'belongsTo' }> {
    const resolvedName = this.resolveBelongsToRelationName(relatedEntity, relationName)
    const relation = this.repository.getRelationDefinition(resolvedName)

    if (relation.kind !== 'belongsTo') {
      throw new RelationError(`Relation "${resolvedName}" on model "${this.repository.definition.name}" is not a belongs-to relation.`)
    }

    return relation
  }

  private applyBelongsToFilter<TRelated extends TableDefinition, TRelatedRelations extends RelationMap = RelationMap>(
    relatedEntity: Entity<TRelated, TRelatedRelations>,
    relationName: ModelRelationPath<TRelations> | undefined,
    boolean: 'and' | 'or',
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    const resolvedRelationName = this.resolveBelongsToRelationName(relatedEntity, relationName)
    const relation = this.resolveBelongsToRelation(relatedEntity, resolvedRelationName)
    const ownerValue = relatedEntity.get(relation.ownerKey as never)

    if (ownerValue === null || typeof ownerValue === 'undefined') {
      return boolean === 'and'
        ? this.whereDoesntHave(resolvedRelationName)
        : this.orWhereDoesntHave(resolvedRelationName)
    }

    return boolean === 'and'
      ? this.withRelationFilter({ relation: resolvedRelationName, negate: false, constraint: query => query.where(relation.ownerKey, ownerValue), boolean: 'and' })
      : this.withRelationFilter({ relation: resolvedRelationName, negate: false, constraint: query => query.where(relation.ownerKey, ownerValue), boolean: 'or' })
  }

  private resolveBelongsToRelationName<TRelated extends TableDefinition, TRelatedRelations extends RelationMap = RelationMap>(
    relatedEntity: Entity<TRelated, TRelatedRelations>,
    relationName?: ModelRelationPath<TRelations>,
  ): ModelRelationPath<TRelations> {
    return relationName ?? this.inferRelationNameFor(relatedEntity, BELONGS_TO_RELATION_KINDS, 'belongs-to')
  }

  private inferRelationNameFor<TRelated extends TableDefinition, TRelatedRelations extends RelationMap = RelationMap>(
    relatedEntity: Entity<TRelated, TRelatedRelations>,
    kinds: readonly RelationDefinition['kind'][],
    label: string,
  ): ModelRelationPath<TRelations> {
    const relatedDefinition = relatedEntity.getRepository().definition
    const candidates = Object.entries(this.repository.definition.relations)
      .filter(([, relation]) => kinds.includes(relation.kind))
      .filter(([, relation]) => {
        const ref = (relation as RelationWithRelatedModel).related()
        const definition = 'definition' in ref ? ref.definition : ref
        return definition.table.tableName === relatedDefinition.table.tableName
      })
      .map(([name]) => name as ModelRelationPath<TRelations>)

    if (candidates.length === 1) {
      return candidates[0]!
    }

    if (candidates.length === 0) {
      throw new RelationError(
        `No ${label} relation on model "${this.repository.definition.name}" matches related model "${relatedDefinition.name}".`,
      )
    }

    throw new RelationError(
      `Multiple ${label} relations on model "${this.repository.definition.name}" match related model "${relatedDefinition.name}". Specify the relation name explicitly.`,
    )
  }

  private applyAttachedToFilter<TRelated extends TableDefinition, TRelatedRelations extends RelationMap = RelationMap>(
    related: Entity<TRelated, TRelatedRelations> | readonly Entity<TRelated, TRelatedRelations>[],
    relationName: ModelRelationPath<TRelations> | undefined,
    boolean: 'and' | 'or',
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
    const entities = Array.isArray(related) ? related : [related as Entity<TRelated, TRelatedRelations>]
    const [first] = entities
    if (!first) {
      throw new RelationError('whereAttachedTo() requires at least one related model.')
    }

    const resolvedName = relationName ?? this.inferRelationNameFor(first, MANY_TO_MANY_RELATION_KINDS, 'many-to-many')
    const relation = this.repository.getRelationDefinition(resolvedName)
    if (!MANY_TO_MANY_RELATION_KINDS.includes(relation.kind)) {
      throw new RelationError(`Relation "${resolvedName}" on model "${this.repository.definition.name}" is not a many-to-many relation.`)
    }

    const relatedReference = (relation as RelationWithRelatedModel).related()
    const relatedTable = ('definition' in relatedReference ? relatedReference.definition : relatedReference).table.tableName
    const mismatched = entities.find(entity => entity.getRepository().definition.table.tableName !== relatedTable)
    if (mismatched) {
      throw new RelationError(`whereAttachedTo() received a "${mismatched.getRepository().definition.name}" model, but relation "${resolvedName}" on model "${this.repository.definition.name}" relates to "${relatedTable}".`)
    }

    const relatedKey = first.getRepository().definition.primaryKey
    const keys = entities
      .map(entity => entity.get(relatedKey as never))
      .filter(key => key !== null && typeof key !== 'undefined')
    return this.withRelationFilter({
      relation: resolvedName,
      negate: false,
      boolean,
      constraint: keys.length === 0
        ? query => query.whereNull(relatedKey as never).whereNotNull(relatedKey as never)
        : query => query.whereIn(relatedKey as never, keys),
    })
  }

  private resolveAggregateTarget(column: string): {
    readonly query: ModelQueryBuilderBase<TTable, TRelations, TLoaded, TScopes, TJoinedTables> | TableQueryBuilder<TTable, Record<string, unknown>>
    readonly column: string
  } {
    if (!column.split('->', 1)[0]!.includes('.')) return { query: this, column }

    const { key, joined, selections, cache } = this.tableQuery[resolveAggregateSource](column, true)
    if (this.tableQuery.getPlan().joins.length === 0) return { query: this, column: key }
    if (joined) return { query: this.getTableQueryBuilder(), column }
    this.assertModelRowSelections()
    const projected = this.tableQuery.addSelect(...selections as never[]) as TableQueryBuilder<TTable, Record<string, unknown>>
    return { query: this.clone(() => cache ? projected.cache(cache) : projected), column: key }
  }

  private extractNumericValues(
    entities: readonly Entity<TTable>[],
    column: string,
    kind: 'sum' | 'avg' | 'min' | 'max',
  ): number[] {
    return entities.flatMap((entity) => {
      const value = entity.get(column as never)
      if (value === null) return []
      const numericValue = readNumericValue(value)
      if (numericValue === undefined) {
        throw new HydrationError(`Model aggregate "${kind}" requires numeric values for column "${column}".`)
      }

      return [numericValue]
    })
  }

}

interface AggregateBuilderResult<
  TTable extends TableDefinition,
  TRelations extends RelationMap,
  TLoaded,
  TScopes extends ModelScopesDefinition,
  TJoinedTables extends string,
> extends RelationAggregateQueryResult {
  readonly query: ModelQueryBuilder<TTable, TRelations, WithAggregateAttributes<TLoaded, this['attributes']>, TScopes, TJoinedTables>
}

type BuilderAggregateMethods<
  TTable extends TableDefinition,
  TRelations extends RelationMap,
  TLoaded,
  TScopes extends ModelScopesDefinition,
  TJoinedTables extends string,
> = RelationAggregateMethods<TRelations, AggregateBuilderResult<TTable, TRelations, TLoaded, TScopes, TJoinedTables>>

declare class ModelQueryBuilderWithAggregates<
  TTable extends TableDefinition,
  TRelations extends RelationMap,
  TLoaded,
  TScopes extends ModelScopesDefinition,
  TJoinedTables extends string,
> extends ModelQueryBuilderBase<TTable, TRelations, TLoaded, TScopes, TJoinedTables> {
  withCount: BuilderAggregateMethods<TTable, TRelations, TLoaded, TScopes, TJoinedTables>['withCount']
  withExists: BuilderAggregateMethods<TTable, TRelations, TLoaded, TScopes, TJoinedTables>['withExists']
  withSum: BuilderAggregateMethods<TTable, TRelations, TLoaded, TScopes, TJoinedTables>['withSum']
  withAvg: BuilderAggregateMethods<TTable, TRelations, TLoaded, TScopes, TJoinedTables>['withAvg']
  withMin: BuilderAggregateMethods<TTable, TRelations, TLoaded, TScopes, TJoinedTables>['withMin']
  withMax: BuilderAggregateMethods<TTable, TRelations, TLoaded, TScopes, TJoinedTables>['withMax']
  withAggregate: BuilderAggregateMethods<TTable, TRelations, TLoaded, TScopes, TJoinedTables>['withAggregate']
}

export type ModelQueryBuilder<
  TTable extends TableDefinition = TableDefinition,
  TRelations extends RelationMap = RelationMap,
  TLoaded = unknown,
  TScopes extends ModelScopesDefinition = EmptyScopeMap,
  TJoinedTables extends string = never,
> = ModelQueryBuilderWithAggregates<TTable, TRelations, TLoaded, TScopes, TJoinedTables>
  & ModelScopeMethods<TTable, TScopes, TRelations, TLoaded, TJoinedTables>

export interface ModelQueryBuilderConstructor {
  new <
    TTable extends TableDefinition = TableDefinition,
    TRelations extends RelationMap = RelationMap,
    TLoaded = unknown,
    TScopes extends ModelScopesDefinition = EmptyScopeMap,
  >(
    repository: ModelRepository<TTable, TScopes>,
    tableQuery: TableQueryBuilder<TTable, Record<string, unknown>>,
    eagerLoads?: readonly EagerLoad[],
    relationFilters?: readonly RelationFilter[],
    aggregateLoads?: readonly ModelAggregateLoad[],
    queryCasts?: Readonly<Record<string, ModelCastDefinition>>,
    scopePredicates?: TableQueryPredicates<TTable>,
    softDeleteMode?: 'with' | 'without' | 'only',
  ): ModelQueryBuilder<TTable, TRelations, TLoaded, TScopes>
}

export const ModelQueryBuilder = ModelQueryBuilderBase as unknown as ModelQueryBuilderConstructor
