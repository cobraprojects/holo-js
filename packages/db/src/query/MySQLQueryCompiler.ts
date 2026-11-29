import type { LogicalColumnKind } from '../schema/types'
import { compactRelationKeys } from './compactRelationKeys'
import { compileMySQLStringLiteral } from '../core/mysqlStringLiteral'
import { SQLQueryCompiler } from './SQLQueryCompiler'
import { serializeRelationKeys, type QueryRelationKeysPredicate } from './ast'
import { splitTablePath } from '../schema/identifiers'
import type { CompiledStatement } from '../core/types'
import type { TableNameFolding } from '../schema/tableIdentityRegistry'
import { formatWallClockSeconds } from '../applicationTime'
import { getApplicationTimezone } from '../applicationTimezone'
import { mysqlTimeZoneName, sameMySQLTimeZone, type DateBucketStorage } from './dateBuckets'
import type { DeleteQueryPlan, InsertStatementOptions, QueryDateBucketSelection, QueryFullTextPredicate, QueryJsonPredicate, QueryJsonUpdateOperation, QueryLikePredicate, QueryLockMode, QueryPredicate, SelectQueryPlan, UpsertQueryPlan } from './ast'

const MYSQL_DECIMAL_DIGITS = 65

const MYSQL_DECIMAL_KEY_INTEGER_DIGITS = 35

const MYSQL_DATE_BUCKET_FORMATS: Readonly<Record<QueryDateBucketSelection['unit'], string>> = {
  year: '%Y',
  month: '%Y-%m',
  day: '%Y-%m-%d',
  hour: '%Y-%m-%d %H:00',
}

function mysqlKeyDecimalScale(values: readonly unknown[]): number | undefined {
  let scale = 0
  let digits = 0
  for (const value of values) {
    if (value === null) continue
    const match = /^[-+]?(?=\d|\.\d)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(value).trim())
    if (!match) return undefined
    const fraction = match[2] ?? ''
    const coefficient = (match[1]! + fraction).replace(/^0+/, '')
    if (!coefficient) continue
    const exponent = Number(match[3] ?? 0)
    const point = coefficient.length + exponent - fraction.length
    digits = Math.max(digits, point)
    scale = Math.max(scale, coefficient.replace(/0+$/, '').length - point)
  }
  return scale <= 30 && digits + scale <= MYSQL_DECIMAL_DIGITS ? scale : undefined
}

export class MySQLQueryCompiler extends SQLQueryCompiler {
  constructor(
    quoteIdentifier: (identifier: string) => string,
    createPlaceholder: (index: number) => string,
    connectionName = 'default',
    private readonly lookupColumn?: (table: string, column: string) => LogicalColumnKind | undefined,
  ) {
    super(quoteIdentifier, createPlaceholder, connectionName)
  }

  protected override compileDateBucket(bucket: QueryDateBucketSelection, storage: DateBucketStorage): string {
    const column = this.compileColumnReference(bucket.column)
    const applicationTimeZone = getApplicationTimezone()
    const timeZone = bucket.timeZone ?? applicationTimeZone
    const wallClock = storage === 'timestamp'
      ? `CONVERT_TZ(${this.compileUtcWallClock(column)}, '+00:00', ${this.createSqlStringLiteral(mysqlTimeZoneName(timeZone))})`
      : storage === 'calendar' || sameMySQLTimeZone(timeZone, applicationTimeZone)
        ? column
        : this.compileConvertedWallClock(column, mysqlTimeZoneName(applicationTimeZone), mysqlTimeZoneName(timeZone))
    return `CASE WHEN ${wallClock} >= '0001-01-01' THEN DATE_FORMAT(${wallClock}, '${MYSQL_DATE_BUCKET_FORMATS[bucket.unit]}') END`
  }

  protected override compileDateBucketHaving(alias: string): string {
    return this.quoteIdentifier(alias)
  }

  private compileUtcWallClock(timestampColumn: string): string {
    return `DATE_ADD('1970-01-01 00:00:00', INTERVAL ROUND(NULLIF(UNIX_TIMESTAMP(${timestampColumn}), 0) * 1000000) MICROSECOND)`
  }

  private compileConvertedWallClock(column: string, from: string, to: string): string {
    const fromZone = this.createSqlStringLiteral(from)
    const converts = `CONVERT_TZ(${column}, ${fromZone}, '+00:00') <> CONVERT_TZ(${column}, ${fromZone}, '+01:00')`
    return `CASE WHEN ${converts} THEN CONVERT_TZ(${column}, ${fromZone}, ${this.createSqlStringLiteral(to)}) END`
  }

  protected override compileMutationTargets(plan: SelectQueryPlan, bindings: unknown[], key: string): string {
    const materialized = plan.limit === undefined && plan.offset === undefined ? { ...plan, distinct: true, orderBy: [] } : plan
    return super.compileMutationTargets(materialized, bindings, key)
  }

  protected override compileRelationKeys(predicate: QueryRelationKeysPredicate, bindings: unknown[]): string {
    if (predicate.keyTypeTable) {
      const kind = this.lookupColumn?.(predicate.keyTypeTable, predicate.column.split('.').at(-1)!)
      const typed = kind && compactRelationKeys(predicate.column, { kind }, predicate.values, !!predicate.calendarDate, 'mysql')
      if (!typed) return this.compilePredicate({ kind: 'comparison', column: predicate.column, operator: 'in', value: predicate.values }, bindings)
      predicate = typed
    }
    const column = this.compileColumnReference(predicate.column)
    let key = 'JSON_UNQUOTE(holo_keys.value)'
    if (predicate.valueType === 'blob') key = `UNHEX(${key})`
    if (predicate.valueType === 'integer' || predicate.valueType === 'decimal') {
      const scale = mysqlKeyDecimalScale(predicate.values)
      if (scale === undefined) return this.compilePredicate({ kind: 'comparison', column: predicate.column, operator: 'in', value: predicate.values }, bindings)
      key = `CAST(${key} AS DECIMAL(65, ${scale}))`
    }
    const timeZone = getApplicationTimezone()
    bindings.push(serializeRelationKeys(predicate.values, value => formatWallClockSeconds(value, timeZone)))
    return `${column} IN (SELECT ${key} FROM JSON_TABLE(${this.createPlaceholder(bindings.length)}, '$[*]' COLUMNS (value JSON PATH '$')) AS holo_keys)`
  }

  override compileTableIdentityLookup(tableName: string): CompiledStatement {
    const { schema, table } = splitTablePath(tableName)
    const schemaLiteral = schema === undefined ? 'NULL' : compileMySQLStringLiteral(schema)
    const tableLiteral = compileMySQLStringLiteral(table)
    return {
      sql: `SELECT COALESCE(\`tables\`.\`TABLE_SCHEMA\`, ${schemaLiteral}, DATABASE()) AS \`schema\`, COALESCE(\`tables\`.\`TABLE_NAME\`, ${tableLiteral}) AS \`name\`, DATABASE() AS \`bare_schema\` FROM (SELECT 1) AS \`probe\` LEFT JOIN information_schema.\`TABLES\` AS \`tables\` ON \`tables\`.\`TABLE_SCHEMA\` = COALESCE(${schemaLiteral}, DATABASE()) AND \`tables\`.\`TABLE_NAME\` = ${tableLiteral}`,
      bindings: [],
      source: `schema:introspect:tableIdentity:${tableName}`,
    }
  }

  override compileTableNameFoldingLookup(): CompiledStatement {
    return { sql: 'SELECT @@lower_case_table_names AS `folding`', bindings: [], source: 'schema:introspect:tableNameFolding' }
  }

  override tableNameFolding(lookup?: Readonly<Record<string, unknown>>): TableNameFolding {
    return Number(lookup?.folding ?? 0) === 0 ? 'none' : 'lower'
  }

  protected override compileLikePredicate(predicate: QueryLikePredicate, bindings: unknown[]): string {
    bindings.push(predicate.value)
    const negation = predicate.negated ? 'NOT ' : ''
    const placeholder = this.createPlaceholder(bindings.length)
    if (predicate.caseSensitive) {
      return `${this.compileLikeSubject(predicate)} ${negation}LIKE BINARY ${placeholder}`
    }

    return predicate.path.length === 0
      ? `${this.compileLikeSubject(predicate)} ${negation}LIKE ${placeholder}`
      : `LOWER(${this.compileLikeSubject(predicate)}) ${negation}LIKE LOWER(${placeholder})`
  }

  protected override compileJsonTextExtraction(column: string, path: readonly string[]): string {
    return `JSON_UNQUOTE(JSON_EXTRACT(${column}, ${this.createJsonPathLiteral(path)}))`
  }

  protected override compileExactTextKey(expression: string): string {
    return `CAST(CONVERT(${expression} USING utf8mb4) AS BINARY)`
  }

  protected override compileTextKey(expression: string): string {
    return `CONCAT(${expression}) COLLATE utf8mb4_0900_bin`
  }

  protected override compileIntegerKey(expression: string): string {
    return `CASE WHEN ${expression} REGEXP '^-?(0|[1-9][0-9]{0,18})([.]0+)?$' AND ${expression} NOT REGEXP '[^-.0-9]' THEN CAST(SUBSTRING_INDEX(${expression}, '.', 1) AS DECIMAL(65, 0)) END`
  }

  protected override compileDecimalKey(expression: string): string {
    return `CASE WHEN ${expression} REGEXP '^-?(0|[1-9][0-9]{0,34})([.][0-9]{1,30}0*)?$' AND ${expression} NOT REGEXP '[^-.0-9]' THEN CAST(LEFT(${expression}, LOCATE('.', CONCAT(${expression}, '.')) + 30) AS DECIMAL(65, 30)) END`
  }

  protected override compileDecimalKeyComparison(lookedUp: string, source: string, operator: string): string {
    const valid = `${source} REGEXP '^-?(0|[1-9][0-9]{0,64})([.][0-9]+)?$' AND ${source} NOT REGEXP '[^-.0-9]'`
    const integer = `SUBSTRING_INDEX(${source}, '.', 1)`
    const digits = `LENGTH(TRIM(LEADING '-' FROM ${integer}))`
    const fraction = `IF(LOCATE('.', ${source}) > 0, TRIM(TRAILING '0' FROM SUBSTRING_INDEX(${source}, '.', -1)), '')`
    const whole = `CASE WHEN ${valid} AND ${fraction} = '' THEN CAST(${integer} AS DECIMAL(65, 0)) END`
    const wide = `${valid} AND ${digits} > ${MYSQL_DECIMAL_KEY_INTEGER_DIGITS} AND ${fraction} <> '' AND ${digits} + LENGTH(${fraction}) <= ${MYSQL_DECIMAL_DIGITS}`
    const wideInteger = `CASE WHEN ${wide} THEN CAST(${integer} AS DECIMAL(65, 0)) END`
    const wideFraction = `CAST(CASE WHEN ${wide} THEN CONCAT(IF(LEFT(${source}, 1) = '-', '-', ''), '0.', ${fraction}) END AS DECIMAL(65, 30))`
    const wideMatch = `${lookedUp} > ${wideInteger} - 1 AND ${lookedUp} < ${wideInteger} + 1 AND TRUNCATE(${lookedUp}, 0) = ${wideInteger} AND ${lookedUp} - TRUNCATE(${lookedUp}, 0) = ${wideFraction}`
    return `(${super.compileDecimalKeyComparison(lookedUp, source, operator)} OR ${lookedUp} ${operator} ${whole} OR (${wideMatch}))`
  }

  protected override compileKeyKind(expression: string): string {
    return `CASE JSON_TYPE(JSON_EXTRACT(JSON_ARRAY(${expression}), '$[0]')) WHEN 'INTEGER' THEN 'integer' WHEN 'UNSIGNED INTEGER' THEN 'integer' WHEN 'DECIMAL' THEN 'decimal' WHEN 'STRING' THEN 'text' END`
  }

  protected override createSqlStringLiteral(value: string): string {
    return compileMySQLStringLiteral(value)
  }

  protected override createJsonPathLiteral(path: readonly string[]): string {
    const serializedPath = path.reduce((current, segment) => {
      if (/^[A-Z_]\w*$/i.test(segment)) {
        return `${current}.${segment}`
      }

      return `${current}.${JSON.stringify(segment)}`
    }, '$')

    return this.createSqlStringLiteral(serializedPath)
  }

  protected override compileLateralJoinSource(subquery: string, alias: string): string {
    return `LATERAL ${subquery} ${this.quoteIdentifier(alias)}`
  }

  protected override compileDeleteTarget(source: DeleteQueryPlan['source']): string {
    return source.alias
      ? `DELETE ${this.quoteIdentifier(source.alias)} FROM ${this.compileWriteTarget(source)}`
      : super.compileDeleteTarget(source)
  }

  protected override compileLockClause(lockMode: QueryLockMode): string {
    return lockMode === 'update' ? 'FOR UPDATE' : 'LOCK IN SHARE MODE'
  }

  protected override compileInsertPrefix(plan: InsertStatementOptions): string {
    return plan.ignoreConflicts ? 'INSERT IGNORE INTO' : 'INSERT INTO'
  }

  protected override compileUpsertSuffix(plan: UpsertQueryPlan, insertColumns: readonly string[]): string {
    if (plan.updateColumns.length === 0) {
      const column = this.quoteIdentifier(plan.uniqueBy[0] ?? insertColumns[0]!)
      return ` ON DUPLICATE KEY UPDATE ${column} = ${column}`
    }
    const updates = plan.updateColumns
      .map(column => `${this.quoteIdentifier(column)} = VALUES(${this.quoteIdentifier(column)})`)
      .join(', ')
    return ` ON DUPLICATE KEY UPDATE ${updates}`
  }

  protected override createDateLiteral(value: Date): string {
    return this.createSqlStringLiteral(formatWallClockSeconds(value, getApplicationTimezone()))
  }

  override truncateCommitsOpenTransaction(): boolean {
    return true
  }

  protected override compileTruncateSql(table: string): string {
    return `TRUNCATE TABLE ${table}`
  }

  protected override compileRandomOrder(): string {
    return 'RAND()'
  }

  protected override compileComparisonPlaceholder(predicate: QueryPredicate, index: number): string {
    const placeholder = this.createPlaceholder(index)
    return predicate.valueType === 'json' ? `CAST(${placeholder} AS JSON)` : placeholder
  }

  protected override compileJsonPredicate(
    predicate: QueryJsonPredicate,
    bindings: unknown[],
  ): string {
    const column = this.compileColumnReference(predicate.column)
    const pathLiteral = this.createJsonPathLiteral(predicate.path)
    const extracted = `JSON_EXTRACT(${column}, ${pathLiteral})`

    if (predicate.jsonMode === 'value') {
      if (predicate.value === null) {
        const extractedType = `JSON_TYPE(${extracted})`
        return predicate.operator === '='
          ? `${extractedType} = 'NULL'`
          : `${extractedType} IS NOT NULL AND ${extractedType} != 'NULL'`
      }

      if (predicate.operator === '=' || predicate.operator === '!=') {
        bindings.push(JSON.stringify(predicate.value))
        return `${extracted} ${predicate.operator} CAST(${this.createPlaceholder(bindings.length)} AS JSON)`
      }

      bindings.push(predicate.value)
      return `JSON_UNQUOTE(${extracted}) ${predicate.operator!.toUpperCase()} ${this.createPlaceholder(bindings.length)}`
    }

    if (predicate.jsonMode === 'key') {
      return `IFNULL(JSON_CONTAINS_PATH(${column}, 'one', ${pathLiteral}), 0)`
    }

    if (predicate.jsonMode === 'contains') {
      bindings.push(JSON.stringify(predicate.value))
      return `COALESCE(JSON_CONTAINS(${extracted}, CAST(${this.createPlaceholder(bindings.length)} AS JSON)), 0)`
    }

    bindings.push(predicate.value)
    return `JSON_LENGTH(${extracted}) ${predicate.operator!.toUpperCase()} ${this.createPlaceholder(bindings.length)}`
  }

  protected override compileJsonUpdateOperations(
    column: string,
    operations: readonly QueryJsonUpdateOperation[],
    bindings: unknown[],
  ): string {
    let expression = `COALESCE(${this.compileColumnReference(column)}, JSON_OBJECT())`

    for (const operation of operations) {
      bindings.push(JSON.stringify(operation.value))
      expression = `JSON_SET(${expression}, ${this.createJsonPathLiteral(operation.path)}, CAST(${this.createPlaceholder(bindings.length)} AS JSON))`
    }

    return expression
  }

  protected override compileFullTextPredicate(
    predicate: QueryFullTextPredicate,
    bindings: unknown[],
  ): string {
    const columns = predicate.columns.map(column => this.compileColumnReference(column)).join(', ')
    bindings.push(predicate.value)
    const modifier = predicate.mode === 'boolean'
      ? ' IN BOOLEAN MODE'
      : ' IN NATURAL LANGUAGE MODE'
    return `MATCH (${columns}) AGAINST (${this.createPlaceholder(bindings.length)}${modifier})`
  }
}
