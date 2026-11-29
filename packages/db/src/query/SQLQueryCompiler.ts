import { formatWithOffset } from '../applicationTime'
import { getApplicationTimezone } from '../applicationTimezone'
import { rawSqlPlaceholders } from './rawSql'
import { NumericAdjustment } from './NumericAdjustment'
import { CompilerError, SecurityError } from '../core/errors'
import { dateBucketSelections, isInlineIntegerValue, keyCastFor, readAllColumnsSelectionTable } from './ast'
import { dateBucketStorage, queryColumnNames, type DateBucketStorage } from './dateBuckets'
import { validateQueryPlan } from './validator'
import { unionOutputOrder } from './unionOutputs'
import { selectionOutputName } from './modelRowProjection'
import type { SchemaDialectName } from '../schema/typeMapping'
import { isTrustedRawPredicate } from './trustedRawPredicate'
import { isTrustedRawSelection } from './trustedRawSelection'
import { quoteTablePath, splitTablePath } from '../schema/identifiers'
import type { CompiledStatement, CompiledStatementMetadata } from '../core/types'
import type { TableNameFolding } from '../schema/tableIdentityRegistry'
import type {
  DeleteQueryPlan,
  QueryDatePredicate,
  QueryLikePredicate,
  QueryRelationKeysPredicate,
  QueryBetweenColumnsPredicate,
  QueryFullTextPredicate,
  QueryHavingClause,
  QueryJsonUpdateOperation,
  QueryJoinClause,
  QueryJsonPredicate,
  QueryLockMode,
  InsertQueryPlan,
  InsertStatementOptions,
  InsertUsingQueryPlan,
  TruncateQueryPlan,
  UpsertQueryPlan,
  QueryDateBucketSelection,
  QueryOrderBy,
  QueryPlan,
  QueryPredicateNode,
  QueryPredicate,
  QueryColumnPredicate,
  QueryKeyCast,
  QueryKeyKind,
  QueryUnknownKeyKind,
  QueryUpdateValue,
  QueryVectorPredicate,
  SelectQueryPlan,
  QueryColumnSelection,
  UpdateQueryPlan,
} from './ast'
import { hasScalarSelections, isOneOfManyAggregatePlan, readScalarExtremum, serializeRelationKeys, withScalarExtremum } from './ast'

type IdentifierQuoter = (identifier: string) => string
type PlaceholderFactory = (index: number) => string

const KEY_KINDS: readonly QueryKeyKind[] = ['integer', 'decimal', 'text']

const UNKNOWN_KIND_KEY_ALIAS = '__holo_key'

const UNKNOWN_KIND_KEYS_ALIAS = '__holo_keys'

const UNION_CURSOR_OPERATORS: ReadonlySet<unknown> = new Set(['>', '<', '='])

export class SQLQueryCompiler {
  protected readonly dialect: SchemaDialectName | undefined = undefined
  protected readonly caseSensitiveIdentifiers: boolean = false

  constructor(
    protected readonly quoteIdentifier: IdentifierQuoter,
    protected readonly createPlaceholder: PlaceholderFactory,
    private readonly connectionName = 'default',
  ) {}

  compile(plan: QueryPlan): CompiledStatement {
    validateQueryPlan(plan, this.dialect)

    switch (plan.kind) {
      case 'select':
        return this.compileSelect(plan)
      case 'insert':
        return this.compileInsert(plan)
      case 'insert-using':
        return this.compileInsertUsing(plan)
      case 'truncate':
        return this.compileTruncate(plan)
      case 'update':
        return this.compileUpdate(plan)
      case 'upsert':
        return this.compileUpsert(plan)
      case 'delete':
        return this.compileDelete(plan)
      default:
        throw new CompilerError(`Unsupported query plan kind "${(plan as { kind: string }).kind}".`)
    }
  }

  substituteBindings(sql: string, bindings: readonly unknown[]): string {
    let result = ''
    let offset = 0
    let nextBinding = 0
    for (const placeholder of rawSqlPlaceholders(sql)) {
      const bindingIndex = typeof placeholder.index === 'undefined' ? nextBinding++ : placeholder.index - 1
      if (bindingIndex >= bindings.length) continue
      result += sql.slice(offset, placeholder.start) + this.createDebugLiteral(bindings[bindingIndex])
      offset = placeholder.end
    }

    return result + sql.slice(offset)
  }

  protected createDebugLiteral(value: unknown): string {
    if (value === null || typeof value === 'undefined') return 'NULL'
    if (typeof value === 'number' || typeof value === 'bigint') return String(value)
    if (typeof value === 'boolean') return this.createBooleanLiteral(value)
    if (value instanceof Date) return this.createDateLiteral(value)
    if (value instanceof Uint8Array) return this.createBinaryLiteral(value)
    if (typeof value === 'string') return this.createSqlStringLiteral(value)
    return this.createSqlStringLiteral(JSON.stringify(value))
  }

  protected createDateLiteral(value: Date): string {
    return this.createSqlStringLiteral(value.toISOString())
  }

  protected createBooleanLiteral(value: boolean): string {
    return value ? '1' : '0'
  }

  protected createBinaryLiteral(value: Uint8Array): string {
    return `X'${Buffer.from(value).toString('hex').toUpperCase()}'`
  }

  private compileRawSql(sql: string, values: readonly unknown[], bindings: unknown[]): string {
    let result = ''
    let offset = 0
    let anonymousIndex = 0
    for (const placeholder of rawSqlPlaceholders(sql)) {
      result += sql.slice(offset, placeholder.start)
      bindings.push(values[typeof placeholder.index === 'undefined' ? anonymousIndex++ : placeholder.index - 1])
      result += this.createPlaceholder(bindings.length)
      offset = placeholder.end
    }
    return result + sql.slice(offset)
  }

  protected compileSelect(plan: SelectQueryPlan): CompiledStatement {
    const bindings: unknown[] = []
    const sql = this.compileSelectSql(plan, bindings)
    return this.withMetadata({
      sql,
      bindings,
      unsafe: this.isUnsafeSelectPlan(plan, true) ? true : undefined,
      source: `query:select:${plan.source.tableName}`,
    }, this.createSelectMetadata(plan))
  }

  compilePaginationCount(plan: SelectQueryPlan): CompiledStatement {
    return this.compileCount({ ...plan, orderBy: [], limit: undefined, offset: undefined, lockMode: undefined })
  }

  compileCount(plan: SelectQueryPlan): CompiledStatement {
    const countsRows = !plan.distinct
      && plan.groupBy.length === 0
      && plan.having.length === 0
      && plan.unions.length === 0
      && plan.selections.every(selection => selection.kind === 'column')
    if (
      countsRows
      && typeof plan.limit === 'undefined'
      && typeof plan.offset === 'undefined'
      && !plan.lockMode
    ) {
      validateQueryPlan(plan, this.dialect)
      this.compile({ ...plan, orderBy: [] })
      return this.compile({
        ...plan,
        orderBy: [],
        selections: [{ kind: 'aggregate', aggregate: 'count', column: '*', alias: '__holo_count' }],
      })
    }
    const statement = this.compile(plan)
    const bindings: unknown[] = []
    const sql = countsRows ? this.compileSelectSql({ ...plan, orderBy: [] }, bindings, '1') : statement.sql
    const metadata = this.createSelectMetadata(plan)
    return this.withMetadata({
      ...statement,
      bindings: countsRows ? bindings : statement.bindings,
      sql: `SELECT COUNT(*) AS ${this.quoteIdentifier('__holo_count')} FROM (${sql}) AS ${this.quoteIdentifier('__holo_counted')}`,
    }, {
      ...metadata,
      selectedShape: { mode: 'projection', columns: [], aggregates: ['__holo_count'], hasRawSelections: false, hasSubqueries: true },
    })
  }

  compileUnionCursorPage(plan: SelectQueryPlan, cursor: QueryPredicateNode | undefined, orderBy: readonly QueryOrderBy[], limit: number, storageTypeAliases: readonly string[] = []): CompiledStatement {
    const statement = this.compile({ ...plan, orderBy: [], limit: undefined, offset: undefined })
    const bindings = [...statement.bindings ?? []]
    const whereClause = cursor ? this.compilePredicates([this.unionCursorPredicate(cursor)], bindings) : ''
    const orderClause = orderBy.map(order => this.compileOrderBy(order, bindings)).join(', ')
    return this.withMetadata({
      ...statement,
      bindings,
      sql: `SELECT *${this.compileUnionCursorStorageTypes(orderBy, storageTypeAliases)} FROM (${statement.sql}) AS ${this.quoteIdentifier('__holo_union_page')}${whereClause} ORDER BY ${orderClause} LIMIT ${limit}`,
    }, this.createSelectMetadata(plan))
  }

  private unionCursorPredicate(predicate: QueryPredicateNode): QueryPredicateNode {
    if (predicate.kind === 'group') return { ...predicate, predicates: predicate.predicates.map(nested => this.unionCursorPredicate(nested)) }
    if (predicate.kind !== 'comparison' || !UNION_CURSOR_OPERATORS.has(predicate.operator)) return predicate
    return {
      kind: 'raw',
      ...(predicate.boolean === undefined ? {} : { boolean: predicate.boolean }),
      sql: `${this.compileUnionCursorOperand(predicate.column)} ${predicate.operator} ?`,
      bindings: [predicate.value],
    }
  }

  protected compileUnionCursorOperand(output: string): string {
    return this.quoteIdentifier(output)
  }

  capturesUnionCursorStorageTypes(): boolean {
    return false
  }

  protected compileUnionCursorStorageTypes(_orderBy: readonly QueryOrderBy[], _aliases: readonly string[]): string {
    return ''
  }

  compileExists(plan: SelectQueryPlan): CompiledStatement {
    const statement = this.compile(plan)
    return this.withMetadata({
      ...statement,
      sql: `SELECT EXISTS (${statement.sql}) AS ${this.quoteIdentifier('__holo_exists')}`,
    }, {
      ...this.createSelectMetadata(plan),
      selectedShape: { mode: 'projection', columns: [], aggregates: [], hasRawSelections: false, hasSubqueries: true },
    })
  }

  protected compileSelectSql(
    plan: SelectQueryPlan,
    bindings: unknown[],
    projection?: string,
  ): string {
    const extremum = readScalarExtremum(plan)
    if (extremum) {
      const source = this.compileSelectSql(withScalarExtremum(plan, undefined), bindings)
      return `SELECT ${extremum.kind.toUpperCase()}(${this.quoteIdentifier(extremum.column)}) FROM (${source}) AS ${this.quoteIdentifier('__holo_extremum')}`
    }
    const buckets = this.compileDateBuckets(plan)
    const selectKeyword = plan.distinct ? 'SELECT DISTINCT' : 'SELECT'
    const selectList = projection ?? (plan.selections.length === 0
      ? '*'
      : plan.selections.map((selection) => {
          if (selection.kind === 'date-bucket') {
            return `${buckets.get(selection.alias)} AS ${this.quoteIdentifier(selection.alias)}`
          }

          if (selection.kind === 'subquery') {
            return `${selection.exists ? 'EXISTS ' : ''}(${this.compileSelectSql(selection.query, bindings)}) AS ${this.quoteIdentifier(selection.alias)}`
          }

          if (selection.kind === 'aggregate') {
            const aggregateColumn = selection.column === '*'
              ? '*'
              : this.compileAggregateInput(selection.column, selection.booleanAsNumber === true)
            const aggregated = `${selection.aggregate.toUpperCase()}(${aggregateColumn})`
            return `${selection.emptyAsZero ? `COALESCE(${aggregated}, 0)` : aggregated} AS ${this.quoteIdentifier(selection.alias)}`
          }

          if (selection.kind === 'raw') {
            return this.compileRawSql(selection.sql, selection.bindings, bindings)
          }

          const allColumnsOf = readAllColumnsSelectionTable(selection.column)
          if (allColumnsOf !== undefined && !selection.alias) {
            return this.compileAllColumnsOf(allColumnsOf, plan)
          }

          const column = this.compileKeyOperand(this.compileColumnReference(selection.column), selection.keyCast)
          return selection.alias
            ? `${column} AS ${this.quoteIdentifier(selection.alias)}`
            : column
        }).join(', '))
    const joinClause = this.compileJoins(plan.joins, bindings)
    const whereClause = this.compilePredicates(plan.predicates.map(predicate => this.dateBucketPredicate(predicate, buckets)), bindings)
    const groupByClause = plan.groupBy.length === 0
      ? ''
      : ` GROUP BY ${plan.groupBy.map(column => buckets.get(column) ?? this.compileColumnReference(column)).join(', ')}`
    const havingClause = this.compileHaving(plan.having, bindings, buckets)
    const unionClause = this.compileUnions(plan.unions, bindings)
    const orderClause = plan.orderBy.length === 0
      ? ''
      : ` ORDER BY ${plan.orderBy.map(orderBy => this.compileSelectOrderBy(plan, orderBy, buckets, bindings)).join(', ')}`
    const lockOf = plan.joins.some(join => join.subquery !== undefined && isOneOfManyAggregatePlan(join.subquery))
      ? this.quoteIdentifier(plan.source.alias ?? splitTablePath(plan.source.tableName).table)
      : undefined
    const compiledLockClause = plan.lockMode ? this.compileLockClause(plan.lockMode, lockOf) : ''
    const lockClause = compiledLockClause ? ` ${compiledLockClause}` : ''
    const limitClause = typeof plan.limit === 'number' ? ` LIMIT ${plan.limit}` : ''
    const offsetClause = typeof plan.offset === 'number' ? ` OFFSET ${plan.offset}` : ''

    const sourceClause = hasScalarSelections(plan) ? '' : ` FROM ${this.compileSource(plan.source)}`
    return `${selectKeyword} ${selectList}${sourceClause}${joinClause}${whereClause}${groupByClause}${havingClause}${unionClause}${orderClause}${limitClause}${offsetClause}${lockClause}`
  }

  protected compileInsert(plan: InsertQueryPlan): CompiledStatement {
    const columns = Object.keys(plan.values[0]!)
    const bindings: unknown[] = []
    const rowsSql = plan.values.map((valueSet) => {
      const placeholders = columns.map((column) => {
        bindings.push(valueSet[column])
        return this.createPlaceholder(bindings.length)
      })
      return `(${placeholders.join(', ')})`
    }).join(', ')

    return this.withMetadata({
      sql: `${this.compileInsertPrefix(plan)} ${this.compileTableReference(plan.source.tableName)} (${columns.map(column => this.quoteIdentifier(column)).join(', ')}) VALUES ${rowsSql}${this.compileInsertSuffix(plan)}`,
      bindings,
      source: `query:insert:${plan.source.tableName}`,
    }, this.createWriteMetadata('insert', plan.source.tableName, this.calculatePlanComplexity(plan)))
  }

  protected compileInsertUsing(plan: InsertUsingQueryPlan): CompiledStatement {
    const bindings: unknown[] = []
    const columns = plan.columns.map(column => this.quoteIdentifier(column)).join(', ')
    const query = this.compileSelectSql(plan.query, bindings)
    const unsafe = this.isUnsafeSelectPlan(plan.query, true)
    const metadata = this.createWriteMetadata('insert', plan.source.tableName, this.calculatePlanComplexity(plan))

    return this.withMetadata({
      sql: `${this.compileInsertPrefix(plan)} ${this.compileTableReference(plan.source.tableName)} (${columns}) ${query}${this.compileInsertSuffix(plan)}`,
      bindings,
      unsafe: unsafe ? true : undefined,
      source: `query:insert:${plan.source.tableName}`,
    }, {
      ...metadata,
      safety: { unsafe, containsRawSql: this.planContainsRawSql(plan.query) },
    })
  }

  compileResolvedTruncate(plan: TruncateQueryPlan, tableName: string): CompiledStatement {
    validateQueryPlan(plan, this.dialect)
    const requested = plan.source.tableName
    const resolved = splitTablePath(tableName)
    const resolvesUnqualifiedRequest = splitTablePath(requested).schema === undefined && Boolean(resolved.schema) && resolved.table === requested
    if (tableName !== requested && !resolvesUnqualifiedRequest) {
      throw new SecurityError(`Resolved table "${tableName}" does not name the requested table "${requested}".`)
    }
    return this.compileTruncate({ ...plan, source: { ...plan.source, tableName } })
  }

  protected compileTruncate(plan: TruncateQueryPlan): CompiledStatement {
    return this.withMetadata({
      sql: this.compileTruncateSql(this.compileTableReference(plan.source.tableName)),
      bindings: [],
      source: `query:delete:${plan.source.tableName}`,
    }, this.createWriteMetadata('delete', plan.source.tableName, this.calculatePlanComplexity(plan)))
  }

  compileReferencingTables(_tableName: string): CompiledStatement | undefined {
    return undefined
  }

  compileTableSchemaLookup(_tableName: string): CompiledStatement | undefined {
    return undefined
  }

  compileTableIdentityLookup(_tableName: string): CompiledStatement | undefined {
    return undefined
  }

  compileTableNameFoldingLookup(): CompiledStatement | undefined {
    return undefined
  }

  tableNameFolding(_lookup?: Readonly<Record<string, unknown>>): TableNameFolding {
    return 'none'
  }

  truncateCommitsOpenTransaction(): boolean {
    return false
  }

  compileSequenceReset(_tableName: string): { readonly probe: CompiledStatement, readonly reset: CompiledStatement } | undefined {
    return undefined
  }

  protected compileTruncateSql(table: string): string {
    return `DELETE FROM ${table}`
  }

  protected compileUpsert(plan: UpsertQueryPlan): CompiledStatement {
    const columns = Object.keys(plan.values[0]!)
    const bindings: unknown[] = []
    const rowsSql = plan.values.map((valueSet) => {
      const placeholders = columns.map((column) => {
        bindings.push(valueSet[column])
        return this.createPlaceholder(bindings.length)
      })
      return `(${placeholders.join(', ')})`
    }).join(', ')

    return this.withMetadata({
      sql: `INSERT INTO ${this.compileTableReference(plan.source.tableName)} (${columns.map(column => this.quoteIdentifier(column)).join(', ')}) VALUES ${rowsSql}${this.compileUpsertSuffix(plan, columns)}`,
      bindings,
      source: `query:upsert:${plan.source.tableName}`,
    }, this.createWriteMetadata('upsert', plan.source.tableName, this.calculatePlanComplexity(plan)))
  }

  protected compileUpdate(plan: UpdateQueryPlan): CompiledStatement {
    const bindings: unknown[] = []
    const assignments = Object.keys(plan.values).map((column) => {
      return `${this.quoteIdentifier(column)} = ${this.compileUpdateValue(column, plan.values[column]!, bindings)}`
    }).join(', ')
    const whereClause = this.compilePredicates(plan.predicates, bindings)
    const returningClause = this.compileReturningClause(plan.returning === true)

    return this.withMetadata({
      sql: `UPDATE ${this.compileWriteTarget(plan.source)} SET ${assignments}${whereClause}${returningClause}`,
      bindings,
      unsafe: this.isUnsafeWritePlan(plan) ? true : undefined,
      source: `query:update:${plan.source.tableName}`,
    }, this.createWriteMetadata('update', plan.source.tableName, this.calculatePlanComplexity(plan), plan.predicates))
  }

  protected compileDelete(plan: DeleteQueryPlan): CompiledStatement {
    const bindings: unknown[] = []
    const whereClause = this.compilePredicates(plan.predicates, bindings)
    const returningClause = this.compileReturningClause(plan.returning === true)

    return this.withMetadata({
      sql: `${this.compileDeleteTarget(plan.source)}${whereClause}${returningClause}`,
      bindings,
      unsafe: this.isUnsafeWritePlan(plan) ? true : undefined,
      source: `query:delete:${plan.source.tableName}`,
    }, this.createWriteMetadata('delete', plan.source.tableName, this.calculatePlanComplexity(plan), plan.predicates))
  }

  protected compileWriteTarget(source: UpdateQueryPlan['source']): string {
    return this.compileSource(source)
  }

  protected compileDeleteTarget(source: DeleteQueryPlan['source']): string {
    return `DELETE FROM ${this.compileWriteTarget(source)}`
  }

  protected withMetadata(
    statement: CompiledStatement,
    metadata: CompiledStatementMetadata,
  ): CompiledStatement {
    Object.defineProperty(statement, 'metadata', {
      value: metadata,
      enumerable: false,
      configurable: true,
      writable: false,
    })
    return statement
  }

  protected createSelectMetadata(plan: SelectQueryPlan): CompiledStatementMetadata {
    const columnSelections = plan.selections.filter(selection => selection.kind === 'column')
    const aggregateSelections = plan.selections.filter(selection => selection.kind === 'aggregate')
    const complexity = this.calculatePlanComplexity(plan)

    return {
      kind: 'select',
      resultMode: 'rows',
      selectedShape: {
        mode: plan.selections.length === 0 ? 'all' : 'projection',
        columns: columnSelections.map(selection => selection.alias ?? selection.column),
        aggregates: aggregateSelections.map(selection => selection.alias),
        hasRawSelections: plan.selections.some(selection => selection.kind === 'raw'),
        hasSubqueries: plan.selections.some(selection => selection.kind === 'subquery'),
      },
      safety: {
        unsafe: this.isUnsafeSelectPlan(plan, true),
        containsRawSql: this.planContainsRawSql(plan),
      },
      debug: {
        tableName: plan.source.tableName,
        hasJoins: plan.joins.length > 0,
        hasUnions: plan.unions.length > 0,
        hasGrouping: plan.groupBy.length > 0,
        hasHaving: plan.having.length > 0,
        complexity,
        lockMode: plan.lockMode,
        intent: 'read',
        transactionAffinity: 'optional',
        streaming: 'buffered',
      },
    }
  }

  protected createWriteMetadata(
    kind: 'insert' | 'update' | 'upsert' | 'delete',
    tableName: string,
    complexity: number,
    predicates: readonly QueryPredicateNode[] = [],
  ): CompiledStatementMetadata {
    return {
      kind,
      resultMode: 'write',
      selectedShape: {
        mode: 'write',
        columns: [],
        aggregates: [],
        hasRawSelections: false,
        hasSubqueries: false,
      },
      safety: {
        unsafe: this.isUnsafeWritePredicates(predicates),
        containsRawSql: predicates.some(predicate => this.predicateContainsRawSql(predicate)),
      },
      debug: {
        tableName,
        hasJoins: false,
        hasUnions: false,
        hasGrouping: false,
        hasHaving: false,
        complexity,
        intent: 'write',
        transactionAffinity: 'required',
        streaming: 'buffered',
      },
    }
  }

  protected calculatePlanComplexity(plan: QueryPlan): number {
    switch (plan.kind) {
      case 'select':
        return 1
          + this.selectionComplexity(plan.selections)
          + plan.joins.length * 2
          + plan.unions.reduce((sum, union) => sum + 1 + this.calculatePlanComplexity(union.query), 0)
          + this.predicateComplexity(plan.predicates)
          + plan.groupBy.length
          + plan.having.length
          + plan.orderBy.length
          + (plan.lockMode ? 1 : 0)
          + (typeof plan.limit === 'number' ? 1 : 0)
          + (typeof plan.offset === 'number' ? 1 : 0)
      case 'insert': {
        const columnCount = Object.keys(plan.values[0]!).length
        return 1 + Math.max(1, columnCount) * Math.max(1, plan.values.length)
      }
      case 'insert-using':
        return 1 + plan.columns.length + this.calculatePlanComplexity(plan.query)
      case 'truncate':
        return 1
      case 'upsert': {
        const columnCount = Object.keys(plan.values[0]!).length
        return 2
          + Math.max(1, columnCount) * Math.max(1, plan.values.length)
          + plan.uniqueBy.length
          + plan.updateColumns.length
      }
      case 'update':
        return 1 + Object.keys(plan.values).length + this.predicateComplexity(plan.predicates)
      case 'delete':
        return 1 + this.predicateComplexity(plan.predicates)
    }
  }

  private selectionComplexity(selections: readonly SelectQueryPlan['selections'][number][]): number {
    return selections.reduce((sum, selection) => {
      if (selection.kind === 'subquery') {
        return sum + 2 + this.calculatePlanComplexity(selection.query)
      }

      if (selection.kind === 'raw' || selection.kind === 'aggregate') {
        return sum + 2
      }

      return sum + 1
    }, 0)
  }

  private predicateComplexity(predicates: readonly QueryPredicateNode[]): number {
    return predicates.reduce((sum, predicate) => {
      if (predicate.kind === 'group') {
        return sum + 1 + this.predicateComplexity(predicate.predicates)
      }

      if (predicate.kind === 'exists' || predicate.kind === 'subquery') {
        return sum + 2 + this.calculatePlanComplexity(predicate.subquery)
      }

      if (
        predicate.kind === 'json'
        || predicate.kind === 'fulltext'
        || predicate.kind === 'vector'
        || predicate.kind === 'raw'
      ) {
        return sum + 2
      }

      return sum + 1
    }, 0)
  }

  protected planContainsRawSql(plan: SelectQueryPlan): boolean {
    return plan.selections.some(selection => selection.kind === 'raw')
      || plan.predicates.some(predicate => this.predicateContainsRawSql(predicate))
      || plan.orderBy.some(orderBy => orderBy.kind === 'raw')
  }

  protected predicateContainsRawSql(predicate: QueryPredicateNode): boolean {
    if (predicate.kind === 'raw') {
      return true
    }

    if (predicate.kind === 'group') {
      return predicate.predicates.some(nested => this.predicateContainsRawSql(nested))
    }

    if (predicate.kind === 'exists' || predicate.kind === 'subquery') {
      return this.planContainsRawSql(predicate.subquery)
    }

    return false
  }

  protected compilePredicates(
    predicates: readonly QueryPredicateNode[],
    bindings: unknown[],
  ): string {
    if (predicates.length === 0) return ''

    const clause = predicates.map((predicate, index) => {
      const compiled = this.compilePredicate(predicate, bindings)
      return this.prefixPredicate(predicate, compiled, index)
    }).join(' ')

    return ` WHERE ${clause}`
  }

  protected compileJoins(joins: readonly QueryJoinClause[], bindings: unknown[]): string {
    if (joins.length === 0) return ''

    return joins.map((join) => {
      const source = this.compileJoinSource(join, bindings)
      if (join.type === 'cross') {
        return ` CROSS JOIN ${source}`
      }

      if (join.lateral) {
        return ` ${join.type.toUpperCase()} JOIN ${source} ON TRUE`
      }

      return ` ${join.type.toUpperCase()} JOIN ${source} ON ${this.compileKeyComparison(this.compileColumnReference(join.leftColumn!), join.keyCasts?.left, join.operator!.toUpperCase(), this.compileColumnReference(join.rightColumn!), join.keyCasts?.right)}`
    }).join('')
  }

  protected compileUnions(unions: SelectQueryPlan['unions'], bindings: unknown[]): string {
    if (unions.length === 0) return ''

    return unions.map((union) => {
      const keyword = union.all ? ' UNION ALL ' : ' UNION '
      return `${keyword}${this.compileSelectSql(union.query, bindings)}`
    }).join('')
  }

  protected compileHaving(
    clauses: readonly QueryHavingClause[],
    bindings: unknown[],
    buckets: ReadonlyMap<string, string> = new Map(),
  ): string {
    if (clauses.length === 0) return ''

    const compiled = clauses.map((clause, index) => {
      const condition = this.compileHavingCondition(clause, bindings, buckets)
      return index === 0 ? condition : `${(clause.boolean ?? 'and').toUpperCase()} ${condition}`
    }).join(' ')

    return ` HAVING ${compiled}`
  }

  private compileHavingCondition(clause: QueryHavingClause, bindings: unknown[], buckets: ReadonlyMap<string, string>): string {
    const bucket = buckets.get(clause.expression)
    const expression = bucket === undefined ? this.compileHavingExpression(clause.expression) : this.compileDateBucketHaving(clause.expression, bucket)
    if (clause.kind === 'null') {
      return `${expression} IS ${clause.negated ? 'NOT ' : ''}NULL`
    }

    if (clause.operator === 'between' || clause.operator === 'not between') {
      const values = clause.value as readonly [unknown, unknown]
      bindings.push(values[0], values[1])
      return `${expression} ${clause.operator.toUpperCase()} ${this.createPlaceholder(bindings.length - 1)} AND ${this.createPlaceholder(bindings.length)}`
    }

    bindings.push(clause.value)
    return `${expression} ${clause.operator.toUpperCase()} ${this.createPlaceholder(bindings.length)}`
  }

  protected compilePredicate(
    predicate: QueryPredicateNode,
    bindings: unknown[],
  ): string {
    if (predicate.kind === 'group') {
      const nested = this.compilePredicateSequence(predicate.predicates, bindings)
      return predicate.negated ? `NOT (${nested})` : `(${nested})`
    }

    if (predicate.kind === 'raw') {
      return this.compileRawSql(predicate.sql, predicate.bindings, bindings)
    }

    if (predicate.kind === 'integer-in') {
      const literals = predicate.values.map((value) => {
        if (!isInlineIntegerValue(value)) {
          throw new CompilerError(`Integer key predicate for column "${predicate.column}" received a value that is not a safe integer.`)
        }
        return String(value)
      })
      return `${this.compileColumnReference(predicate.column)} IN (${literals.join(', ')})`
    }

    if (predicate.kind === 'relation-keys') {
      return this.compileRelationKeys(predicate, bindings)
    }

    if (predicate.kind === 'exists') {
      const nested = this.compileSelectSql(predicate.subquery, bindings)
      return `${predicate.negated ? 'NOT ' : ''}EXISTS (${nested})`
    }

    if (predicate.kind === 'subquery') {
      const keySelection = predicate.subquery.selections[0]
      if (predicate.operator === 'in' && keySelection?.kind === 'column' && keySelection.unknownKeyKind) {
        return this.compileUnknownKindKeyIn(this.compileColumnReference(predicate.column), predicate.subquery, { ...keySelection, unknownKeyKind: keySelection.unknownKeyKind }, bindings)
      }
      const nested = predicate.mutationTargetKey ? this.compileMutationTargets(predicate.subquery, bindings, predicate.mutationTargetKey) : this.compileSelectSql(predicate.subquery, bindings)
      const column = this.compileColumnReference(predicate.column)
      if (predicate.operator === 'in' || predicate.operator === 'not in') {
        return `${column} ${predicate.operator.toUpperCase()} (${nested})`
      }

      return `${column} ${predicate.operator.toUpperCase()} (${nested})`
    }

    if (predicate.kind === 'date') {
      bindings.push(predicate.value)
      return this.compileDatePredicate(predicate, this.createPlaceholder(bindings.length))
    }

    if (predicate.kind === 'json') {
      return this.compileJsonPredicate(predicate, bindings)
    }

    if (predicate.kind === 'fulltext') {
      return this.compileFullTextPredicate(predicate, bindings)
    }

    if (predicate.kind === 'vector') {
      return this.compileVectorPredicate(predicate, bindings)
    }

    if (predicate.kind === 'null') {
      return `${this.compileColumnReference(predicate.column)} IS ${predicate.negated ? 'NOT ' : ''}NULL`
    }

    if (predicate.kind === 'like') {
      return this.compileLikePredicate(predicate, bindings)
    }

    if (predicate.kind === 'between-columns') {
      return this.compileBetweenColumnsPredicate(predicate, bindings)
    }

    if (predicate.kind === 'column') {
      return this.compileColumnComparison(predicate)
    }

    if (predicate.operator === 'in' || predicate.operator === 'not in') {
      const values = predicate.value as readonly unknown[]
      const placeholders = values.map((value) => {
        bindings.push(value)
        return this.compileComparisonPlaceholder(predicate, bindings.length)
      }).join(', ')
      return `${this.compileComparisonSubject(predicate)} ${predicate.operator.toUpperCase()} (${placeholders})`
    }

    if (predicate.operator === 'between' || predicate.operator === 'not between') {
      const values = predicate.value as readonly [unknown, unknown]
      bindings.push(values[0], values[1])
      return `${this.compileComparisonSubject(predicate)} ${predicate.operator.toUpperCase()} ${this.compileComparisonPlaceholder(predicate, bindings.length - 1)} AND ${this.compileComparisonPlaceholder(predicate, bindings.length)}`
    }

    bindings.push(predicate.value)
    return `${this.compileComparisonSubject(predicate)} ${predicate.operator.toUpperCase()} ${this.compileComparisonPlaceholder(predicate, bindings.length)}`
  }

  protected compileMutationTargets(plan: SelectQueryPlan, bindings: unknown[], key: string): string {
    return `SELECT ${this.quoteIdentifier(key)} FROM (${this.compileSelectSql(plan, bindings)}) AS __holo_mutation_targets`
  }

  protected compileRelationKeys(predicate: QueryRelationKeysPredicate, bindings: unknown[]): string {
    const column = this.compileComparisonSubject({ column: predicate.column, valueType: predicate.calendarDate ? 'date' : undefined })
    const timeZone = getApplicationTimezone()
    if (this.dialect === 'sqlite') {
      bindings.push(serializeRelationKeys(predicate.values, value => formatWithOffset(value, timeZone)))
      const key = predicate.valueType === 'blob' ? 'unhex(value)' : '+value'
      return `${column} IN (SELECT ${key} FROM json_each(${this.createPlaceholder(bindings.length)}))`
    }
    const elements: string[] = []
    let hasNull = false
    for (const value of predicate.values) {
      if (value === null) {
        hasNull = true
        continue
      }
      const text = value instanceof Date ? formatWithOffset(value, timeZone)
        : value instanceof Uint8Array ? `\\x${Buffer.from(value).toString('hex')}` : String(value)
      elements.push(`"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`)
    }
    bindings.push(`{${elements.join(',')}}`)
    const comparison = `${column} = ANY(${this.createPlaceholder(bindings.length)})`
    return hasNull ? `(${comparison} OR NULL)` : comparison
  }

  protected compileColumnComparison(predicate: QueryColumnPredicate): string {
    if (predicate.keyCasts?.unknownKind) return this.compileUnknownKindKeyComparison(predicate, predicate.keyCasts.unknownKind)
    return this.compileKeyComparison(this.compileColumnReference(predicate.column), predicate.keyCasts?.left, predicate.operator.toUpperCase(), this.compileColumnReference(predicate.compareTo), predicate.keyCasts?.right)
  }

  private compileUnknownKindKeyComparison(predicate: QueryColumnPredicate, unknownKind: QueryUnknownKeyKind): string {
    const operator = predicate.operator.toUpperCase()
    const unknown = this.compileColumnReference(predicate.column)
    const known = this.compileColumnReference(predicate.compareTo)
    const branches = KEY_KINDS.map((kind) => {
      const comparison = this.compileKeyComparison(this.compileKeyOfKind(unknown, kind), undefined, operator, known, keyCastFor(unknownKind.otherKind, kind, unknownKind.decimalPlaces))
      return `WHEN ${this.createSqlStringLiteral(kind)} THEN ${comparison}`
    })
    return `CASE ${this.compileKeyKind(unknown, unknownKind.table, unknownKind.column)} ${branches.join(' ')} ELSE ${this.compileUnknownKindFallback(unknown, known, operator)} END`
  }

  private compileUnknownKindKeyIn(column: string, subquery: SelectQueryPlan, selection: QueryColumnSelection & { readonly unknownKeyKind: QueryUnknownKeyKind }, bindings: unknown[]): string {
    const { unknownKeyKind } = selection
    const key = this.quoteIdentifier(UNKNOWN_KIND_KEY_ALIAS)
    const keys = { ...subquery, selections: Object.freeze([Object.freeze({ kind: 'column' as const, column: selection.column, alias: UNKNOWN_KIND_KEY_ALIAS })]) }
    const kind = this.compileKeyKind(key, unknownKeyKind.table, unknownKeyKind.column)
    const arms = [
      ...KEY_KINDS.map(keyKind => [this.compileKeyOperand(this.compileKeyOfKind(key, keyKind), keyCastFor(keyKind, unknownKeyKind.otherKind), keyKind === 'decimal' ? this.compileKeyDecimalPlaces(unknownKeyKind.table, unknownKeyKind.column) : undefined), `${kind} = ${this.createSqlStringLiteral(keyKind)}`] as const),
      [this.compileKeyOfKind(key, unknownKeyKind.otherKind), `${kind} IS NULL`] as const,
    ]
    return `(${arms.map(([selected, condition]) => `${column} IN (SELECT ${selected} FROM (${this.compileSelectSql(keys, bindings)}) AS ${this.quoteIdentifier(UNKNOWN_KIND_KEYS_ALIAS)} WHERE ${condition})`).join(' OR ')})`
  }

  private compileKeyComparison(left: string, leftCast: QueryKeyCast | undefined, operator: string, right: string, rightCast?: QueryKeyCast): string {
    if (leftCast === 'decimal') return this.compileDecimalKeyComparison(right, left, operator)
    if (rightCast === 'decimal') return this.compileDecimalKeyComparison(left, right, operator)
    return `${this.compileKeyOperand(left, leftCast)} ${operator} ${this.compileKeyOperand(right, rightCast)}`
  }

  protected compileDecimalKeyComparison(lookedUp: string, source: string, operator: string): string {
    return `${lookedUp} ${operator} ${this.compileDecimalKey(source)}`
  }

  private compileKeyOperand(expression: string, cast?: QueryKeyCast, decimalPlaces?: string): string {
    if (typeof cast === 'object') return this.compileDecimalTextKey(expression, this.createDebugLiteral(cast.places))
    if (cast === 'exactText') return this.compileExactTextKey(expression)
    if (cast === 'text') return this.compileTextKey(expression)
    if (cast === 'decimalText') return this.compileDecimalTextKey(expression, decimalPlaces)
    if (cast === 'integer') return this.compileIntegerKey(expression)
    if (cast === 'decimal') return this.compileDecimalKey(expression)
    return expression
  }

  protected compileExactTextKey(expression: string): string {
    return `CAST(${expression} AS TEXT) COLLATE "C"`
  }

  protected compileTextKey(expression: string): string {
    return `CAST(${expression} AS TEXT)`
  }

  protected compileDecimalTextKey(expression: string, _places?: string): string {
    return this.compileTextKey(expression)
  }

  protected compileIntegerKey(_expression: string): string {
    throw new CompilerError('Integer key comparisons require a dialect-specific compiler.')
  }

  protected compileDecimalKey(_expression: string): string {
    throw new CompilerError('Decimal key comparisons require a dialect-specific compiler.')
  }

  protected compileKeyKind(_expression: string, _table: string, _column: string): string {
    throw new CompilerError('Key comparisons against columns of unknown kind require a dialect-specific compiler.')
  }

  protected compileKeyDecimalPlaces(_table: string, _column: string): string {
    return '2'
  }

  protected compileKeyOfKind(expression: string, _kind: QueryKeyKind): string {
    return expression
  }

  protected compileUnknownKindFallback(left: string, right: string, operator: string): string {
    return `${left} ${operator} ${right}`
  }

  protected compileComparisonSubject(predicate: Pick<QueryPredicate, 'column' | 'valueType'>): string {
    const column = this.compileColumnReference(predicate.column)
    return predicate.valueType === 'exactText' ? this.compileExactTextKey(column) : column
  }

  protected compileComparisonPlaceholder(_predicate: QueryPredicate, index: number): string {
    return this.createPlaceholder(index)
  }

  protected compileBetweenColumnsPredicate(
    predicate: QueryBetweenColumnsPredicate,
    bindings: unknown[],
  ): string {
    const [lower, upper] = predicate.bounds
    const range = `${this.compileColumnReference(lower)} AND ${this.compileColumnReference(upper)}`
    const operator = predicate.negated ? 'NOT BETWEEN' : 'BETWEEN'
    if ('column' in predicate.subject) {
      return `${this.compileColumnReference(predicate.subject.column)} ${operator} ${range}`
    }

    bindings.push(predicate.subject.value)
    return `${this.createPlaceholder(bindings.length)} ${operator} ${range}`
  }

  protected compileLikeSubject(predicate: QueryLikePredicate): string {
    const column = this.compileColumnReference(predicate.column)
    return predicate.path.length === 0 ? column : this.compileJsonTextExtraction(column, predicate.path)
  }

  protected compileJsonTextExtraction(column: string, _path: readonly string[]): string {
    throw new CompilerError(`Dialect does not implement JSON text extraction for "${column}".`)
  }

  protected compileLikePredicate(
    predicate: QueryLikePredicate,
    bindings: unknown[],
  ): string {
    if (predicate.caseSensitive) {
      throw new CompilerError('This database engine does not support case-sensitive like operations.')
    }

    bindings.push(predicate.value)
    return `${this.compileLikeSubject(predicate)} ${predicate.negated ? 'NOT ' : ''}LIKE ${this.createPlaceholder(bindings.length)}`
  }

  protected compileDatePredicate(
    predicate: QueryDatePredicate,
    placeholder: string,
  ): string {
    const column = this.compileColumnReference(predicate.column)
    switch (predicate.part) {
      case 'instant':
        return `${column} ${predicate.operator.toUpperCase()} ${placeholder}`
      case 'date':
        return `DATE(${column}) ${predicate.operator.toUpperCase()} ${placeholder}`
      case 'time':
        return `TIME(${column}) ${predicate.operator.toUpperCase()} ${placeholder}`
      case 'year':
        return `EXTRACT(YEAR FROM ${column}) ${predicate.operator.toUpperCase()} ${placeholder}`
      case 'month':
        return `EXTRACT(MONTH FROM ${column}) ${predicate.operator.toUpperCase()} ${placeholder}`
      case 'day':
        return `EXTRACT(DAY FROM ${column}) ${predicate.operator.toUpperCase()} ${placeholder}`
      default:
        throw new CompilerError(`Unsupported date predicate part "${(predicate as QueryDatePredicate).part}".`)
    }
  }

  protected compileJsonPredicate(
    predicate: QueryJsonPredicate,
    _bindings: unknown[],
  ): string {
    throw new CompilerError(`Dialect does not implement JSON predicate compilation for "${predicate.column}".`)
  }

  protected compileFullTextPredicate(
    predicate: QueryFullTextPredicate,
    _bindings: unknown[],
  ): string {
    throw new CompilerError(`Dialect does not implement full-text predicate compilation for "${predicate.columns.join(', ')}".`)
  }

  protected compileVectorPredicate(
    predicate: QueryVectorPredicate,
    bindings: unknown[],
  ): string {
    const distance = this.compileVectorDistanceExpression(predicate.column, predicate.vector, bindings)
    bindings.push(1 - predicate.minSimilarity)
    return `${distance} <= ${this.createPlaceholder(bindings.length)}`
  }

  private compileAggregateInput(column: string, booleanAsNumber: boolean): string {
    const reference = this.compileColumnReference(column)
    return booleanAsNumber ? `CASE WHEN ${reference} THEN 1 WHEN NOT ${reference} THEN 0 END` : reference
  }

  protected compileOrderBy(orderBy: SelectQueryPlan['orderBy'][number], bindings: unknown[]): string {
    if (orderBy.kind === 'random') {
      return this.compileRandomOrder()
    }

    if (orderBy.kind === 'raw') {
      return this.compileRawSql(orderBy.sql, orderBy.bindings, bindings)
    }

    if (orderBy.kind === 'vector') {
      return `${this.compileVectorDistanceExpression(orderBy.column, orderBy.vector, bindings)} ASC`
    }

    return `${this.compileColumnReference(orderBy.column)} ${orderBy.direction.toUpperCase()}`
  }

  private compileSelectOrderBy(plan: SelectQueryPlan, orderBy: QueryOrderBy, buckets: ReadonlyMap<string, string>, bindings: unknown[]): string {
    if (plan.unions.length > 0) return this.compileOrderBy(unionOutputOrder(plan, orderBy, this.caseSensitiveIdentifiers), bindings)
    const bucket = orderBy.kind === 'column' ? buckets.get(orderBy.column) : undefined
    return bucket !== undefined && orderBy.kind === 'column' ? `${bucket} ${orderBy.direction.toUpperCase()}` : this.compileOrderBy(orderBy, bindings)
  }

  private compileDateBuckets(plan: SelectQueryPlan): ReadonlyMap<string, string> {
    const buckets = dateBucketSelections(plan)
    if (buckets.size === 0) return new Map()
    const fold = (name: string) => this.caseSensitiveIdentifiers ? name : name.toLowerCase()
    const columns = new Set(queryColumnNames(plan, this.connectionName).map(fold))
    const outputs = plan.selections.flatMap((selection) => {
      const name = selectionOutputName(selection)
      return name === undefined ? [] : [fold(name)]
    })
    return new Map([...buckets].map(([alias, bucket]) => {
      if (columns.has(fold(alias))) throw new SecurityError(`Date bucket alias "${alias}" is the name of a column of the query, so the database could read the column instead. Choose another alias.`)
      if (plan.groupBy.some(column => column !== alias && fold(column.slice(column.lastIndexOf('.') + 1)) === fold(alias))) throw new SecurityError(`Date bucket alias "${alias}" is the name of a grouped column, so the database could read the column instead. Choose another alias.`)
      if (outputs.filter(output => output === fold(alias)).length > 1) throw new SecurityError(`Date bucket alias "${alias}" is already the name of another selected column.`)
      return [alias, this.compileDateBucket(bucket, dateBucketStorage(plan, bucket, this.connectionName))]
    }))
  }

  protected compileDateBucketHaving(_alias: string, expression: string): string {
    return expression
  }

  protected compileDateBucket(_bucket: QueryDateBucketSelection, _storage: DateBucketStorage): string {
    throw new CompilerError('The active query compiler does not support date buckets.')
  }

  private dateBucketPredicate(predicate: QueryPredicateNode, buckets: ReadonlyMap<string, string>): QueryPredicateNode {
    if (predicate.kind === 'group') return { ...predicate, predicates: predicate.predicates.map(nested => this.dateBucketPredicate(nested, buckets)) }
    if ((predicate.kind !== 'comparison' && predicate.kind !== 'null') || predicate.dateBucket !== true) return predicate
    const bucket = buckets.get(predicate.column)
    if (bucket === undefined) throw new CompilerError(`"${predicate.column}" is not a date bucket of this query.`)
    const boolean = predicate.boolean === undefined ? {} : { boolean: predicate.boolean }
    if (predicate.kind === 'null') return { kind: 'raw', ...boolean, sql: `${bucket} IS ${predicate.negated ? 'NOT ' : ''}NULL`, bindings: [] }
    if (!UNION_CURSOR_OPERATORS.has(predicate.operator)) throw new CompilerError(`A date bucket can't be compared with "${predicate.operator}".`)
    return { kind: 'raw', ...boolean, sql: `${bucket} ${predicate.operator} ?`, bindings: [predicate.value] }
  }

  protected compileRandomOrder(): string {
    return 'RANDOM()'
  }

  protected compileInsertPrefix(_plan: InsertStatementOptions): string {
    return 'INSERT INTO'
  }

  protected compileInsertSuffix(_plan: InsertStatementOptions): string {
    if (_plan.returningColumn) return ` RETURNING ${this.quoteIdentifier(_plan.returningColumn)}`
    return _plan.returning === true ? ' RETURNING *' : ''
  }

  protected compileUpsertSuffix(plan: UpsertQueryPlan, _insertColumns: readonly string[]): string {
    const conflictColumns = plan.uniqueBy.map(column => this.quoteIdentifier(column)).join(', ')
    const returning = plan.returning === true ? ' RETURNING *' : ''
    if (plan.updateColumns.length === 0) {
      return ` ON CONFLICT (${conflictColumns}) DO NOTHING${returning}`
    }

    const updates = plan.updateColumns
      .map(column => `${this.quoteIdentifier(column)} = EXCLUDED.${this.quoteIdentifier(column)}`)
      .join(', ')
    return ` ON CONFLICT (${conflictColumns}) DO UPDATE SET ${updates}${returning}`
  }

  protected compileReturningClause(returning: boolean): string {
    return returning ? ' RETURNING *' : ''
  }

  protected compileHavingExpression(expression: string): string {
    const aggregateMatch = expression.match(/^(count|sum|avg|min|max)\((\*|[A-Z_]\w*)\)$/i)
    if (aggregateMatch) {
      const [, fn, column] = aggregateMatch
      if (column === '*') {
        return `${fn!.toUpperCase()}(*)`
      }
      return `${fn!.toUpperCase()}(${this.compileColumnReference(column!)})`
    }

    return this.compileColumnReference(expression)
  }

  protected compileColumnReference(reference: string): string {
    const { schema: table, table: column } = splitTablePath(reference)
    return table === undefined
      ? this.quoteIdentifier(column)
      : `${this.compileTableReference(table)}.${this.quoteIdentifier(column)}`
  }

  protected compileAllColumnsOf(tableReference: string, _plan: SelectQueryPlan): string {
    return `${this.compileTableReference(tableReference)}.*`
  }

  protected compileTableReference(reference: string): string {
    return quoteTablePath({ quoteIdentifier: segment => this.quoteIdentifier(segment) }, reference)
  }

  protected compileSource(source: SelectQueryPlan['source']): string {
    const table = this.compileTableReference(source.tableName)
    return source.alias
      ? `${table} AS ${this.quoteIdentifier(source.alias)}`
      : table
  }

  protected compileJoinSource(join: QueryJoinClause, bindings: unknown[]): string {
    if (join.subquery) {
      const subquery = `(${this.compileSelectSql(join.subquery, bindings)})`
      if (join.lateral) {
        return this.compileLateralJoinSource(subquery, join.alias!)
      }

      return `${subquery} AS ${this.quoteIdentifier(join.alias!)}`
    }

    return this.compileSource({ kind: 'table', tableName: join.table!, alias: join.alias })
  }

  protected compileLateralJoinSource(_subquery: string, _alias: string): string {
    throw new CompilerError('The active dialect does not support lateral joins.')
  }

  protected compileUpdateValue(
    column: string,
    value: QueryUpdateValue,
    bindings: unknown[],
  ): string {
    if (value instanceof NumericAdjustment) {
      bindings.push(value.amount)
      return `${this.quoteIdentifier(column)} + ${this.createPlaceholder(bindings.length)}`
    }

    if (Array.isArray(value)) {
      return this.compileJsonUpdateOperations(column, value, bindings)
    }

    if (this.isJsonUpdateOperation(value)) {
      return this.compileJsonUpdateOperations(column, [value], bindings)
    }

    bindings.push(value)
    return this.createPlaceholder(bindings.length)
  }

  protected compileJsonUpdateOperations(
    column: string,
    _operations: readonly QueryJsonUpdateOperation[],
    _bindings: unknown[],
  ): string {
    throw new CompilerError(`Dialect does not implement JSON update compilation for "${column}".`)
  }

  protected compileVectorDistanceExpression(_column: string, _vector: readonly number[], _bindings: unknown[]): string {
    throw new CompilerError('The active dialect does not support vector similarity clauses.')
  }

  protected compileLockClause(_lockMode: QueryLockMode, _lockOf?: string): string {
    throw new CompilerError('The active dialect does not support pessimistic lock clauses.')
  }

  protected escapeSqlString(value: string): string {
    return value.replaceAll('\'', '\'\'')
  }

  protected createSqlStringLiteral(value: string): string {
    return `'${this.escapeSqlString(value)}'`
  }

  protected createJsonPathLiteral(path: readonly string[]): string {
    const serializedPath = path.reduce((current, segment) => {
      if (/^[A-Z_]\w*$/i.test(segment)) {
        return `${current}.${segment}`
      }

      return `${current}["${segment.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"]`
    }, '$')

    return this.createSqlStringLiteral(serializedPath)
  }

  protected createPostgresPathLiteral(path: readonly string[]): string {
    const serializedPath = path
      .map(segment => `"${segment.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`)
      .join(',')
    return this.createSqlStringLiteral(`{${serializedPath}}`)
  }

  protected isJsonUpdateOperation(value: QueryUpdateValue): value is QueryJsonUpdateOperation {
    return typeof value === 'object' && value !== null && 'kind' in value && (value as { kind?: unknown }).kind === 'json-set'
  }

  protected isUnsafeSelectPlan(plan: SelectQueryPlan, root = false): boolean {
    const hasUnsafeSelection = plan.selections.some(selection => (
      (selection.kind === 'raw' && !isTrustedRawSelection(selection))
      || (selection.kind === 'subquery' && this.isUnsafeSelectPlan(selection.query))
    ))
    const hasUnsafePredicate = plan.predicates.some(predicate => (
      root ? this.isUnsafeRootPredicate(predicate) : this.isUnsafePredicate(predicate)
    ))
    const hasUnsafeOrder = plan.orderBy.some(orderBy => orderBy.kind === 'raw')
    const hasUnsafeUnion = plan.unions.some(union => this.isUnsafeSelectPlan(union.query))
    const hasUnsafeJoin = plan.joins.some(join => typeof join.subquery !== 'undefined' && this.isUnsafeSelectPlan(join.subquery))
    return hasUnsafeSelection || hasUnsafePredicate || hasUnsafeOrder || hasUnsafeUnion || hasUnsafeJoin
  }

  protected isUnsafeWritePlan(plan: UpdateQueryPlan | DeleteQueryPlan): boolean {
    return this.isUnsafeWritePredicates(plan.predicates)
  }

  private isUnsafeWritePredicates(predicates: readonly QueryPredicateNode[]): boolean {
    return predicates.some(predicate => this.isUnsafeRootPredicate(predicate))
  }

  private isUnsafeRootPredicate(predicate: QueryPredicateNode): boolean {
    if (predicate.kind === 'raw') {
      return !isTrustedRawPredicate(predicate)
    }

    return this.isUnsafePredicate(predicate)
  }

  protected isUnsafePredicate(predicate: QueryPredicateNode): boolean {
    if (predicate.kind === 'raw') {
      return true
    }

    if (predicate.kind === 'group') {
      return predicate.predicates.some(nested => this.isUnsafePredicate(nested))
    }

    if (predicate.kind === 'exists' || predicate.kind === 'subquery') {
      return this.isUnsafeSelectPlan(predicate.subquery)
    }

    return false
  }

  private compilePredicateSequence(
    predicates: readonly QueryPredicateNode[],
    bindings: unknown[],
  ): string {
    return predicates.map((predicate, index) => {
      const compiled = this.compilePredicate(predicate, bindings)
      return this.prefixPredicate(predicate, compiled, index)
    }).join(' ')
  }

  protected prefixPredicate(
    predicate: QueryPredicateNode,
    compiled: string,
    index: number,
  ): string {
    if (index === 0) {
      return compiled
    }

    const boolean = (predicate.boolean ?? 'and').toUpperCase()
    return `${boolean} ${compiled}`
  }
}
