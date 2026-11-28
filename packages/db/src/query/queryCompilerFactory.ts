import { mysqlKeyTypes, postgresKeyTypes } from '../schema/columnListing'
import type { DatabaseContext } from '../core/DatabaseContext'
import { CompilerError } from '../core/errors'
import { MySQLQueryCompiler } from './MySQLQueryCompiler'
import { PostgresQueryCompiler } from './PostgresQueryCompiler'
import type { SQLQueryCompiler } from './SQLQueryCompiler'
import { SQLiteQueryCompiler } from './SQLiteQueryCompiler.impl'

export function createQueryCompiler(connection: DatabaseContext): SQLQueryCompiler {
  const dialect = connection.getDialect()
  const args = [
    (identifier: string) => dialect.quoteIdentifier(identifier),
    (index: number) => dialect.createPlaceholder(index),
    connection.getConnectionName(),
  ] as const

  if (dialect.name.startsWith('sqlite')) return new SQLiteQueryCompiler(...args)
  if (dialect.name.startsWith('postgres')) return new PostgresQueryCompiler(...args,
    (table, column) => postgresKeyTypes.getLoaded(connection, table)?.get(column))
  if (dialect.name.startsWith('mysql')) return new MySQLQueryCompiler(...args,
    (table, column) => mysqlKeyTypes.getLoaded(connection, table)?.get(column))

  throw new CompilerError(`The active query compiler does not support dialect "${dialect.name}".`)
}
