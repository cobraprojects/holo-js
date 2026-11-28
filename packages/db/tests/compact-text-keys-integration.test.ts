import { randomUUID } from 'node:crypto'
import { describe, expect, it, onTestFinished } from 'vitest'
import { column, defineGeneratedTable, defineModel, holoRuntimeInternals } from '../src'
import { integrationDrivers, mysqlIntegration, openDatabase, postgresIntegration } from './support/database'

it.each(integrationDrivers(['sqlite', 'postgres', 'mysql']))('matches a text key containing an unpaired surrogate in a large lookup on %s', async (driver) => {
  const { db, schema } = await openDatabase(driver)
  const name = `text_keys_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  await schema.createTable(name, table => { table.string('id').primaryKey() })
  onTestFinished(() => schema.dropTable(name))
  const keys = defineGeneratedTable(name, { id: column.string().primaryKey() })
  const Model = defineModel(keys, { timestamps: false })
  const id = 'key\uD800'
  await db.table(keys).insert({ id })

  expect(await Model.query().whereKey([id, ...Array<string>(256).fill('other')]).count()).toBe(1)
})

it('looks up enum primary keys beyond the SQLite parameter limit', async () => {
  const { db, schema } = await openDatabase('sqlite')
  const values = ['open', 'closed'] as const
  await schema.createTable('enum_keys', table => { table.enum('id', values).primaryKey() })
  const keys = defineGeneratedTable('enum_keys', { id: column.enum(values).primaryKey() })
  const Model = defineModel(keys, { timestamps: false })
  await db.table(keys).insert([{ id: 'open' }, { id: 'closed' }])

  expect(await Model.query().whereKey(Array<string>(33_000).fill('open')).pluck('id')).toEqual(['open'])
})

describe.each(integrationDrivers(['sqlite', 'postgres', 'mysql']))('name-only key lookups on %s', (driver) => {
  it.each(['string', 'integer'] as const)('looks up %s keys beyond the parameter limit', async (kind) => {
    const { db, schema } = await openDatabase(driver, { connectionName: 'secondary' })
    const name = `items_${randomUUID().replaceAll('-', '').slice(0, 12)}`
    await schema.createTable(name, table => { table[kind]('code').primaryKey() })
    onTestFinished(() => schema.dropTable(name))
    onTestFinished(holoRuntimeInternals.useGeneratedSchemaConnection('default'))
    const Item = defineModel(name, { connectionName: 'secondary', primaryKey: 'code', timestamps: false })
    const code = (id: number) => kind === 'integer' ? id : String(id)
    await db.table(name).insert([{ code: code(1) }, { code: code(-1) }])
    const codes = Array.from({ length: 65_536 }, (_, index) => driver !== 'mysql' && index % 2 ? index : code(index))
    expect(await Item.query().whereKey(codes).pluck('code')).toEqual([code(1)])
  })
})

it.skipIf(!postgresIntegration)('preserves SQL nulls in positive and negated lookups with array_nulls off', async () => {
  const { db, schema } = await openDatabase('postgres')
  const name = `null_keys_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  await schema.createTable(name, table => { table.string('id').primaryKey() })
  onTestFinished(() => schema.dropTable(name))
  const keys = defineGeneratedTable(name, { id: column.string().primaryKey() })
  const Model = defineModel(keys, { timestamps: false })
  await db.table(keys).insert([{ id: 'NULL' }, { id: 'match' }, { id: 'other' }])
  const allowed = [null, ...Array<string>(256).fill('match')]
  await db.transaction(async tx => {
    await tx.queryCompiled({ sql: 'SET LOCAL array_nulls = off', source: 'query' })
    expect(await Model.query().whereKey(allowed).pluck('id')).toEqual(['match'])
    expect(await Model.query().whereNot(q => q.whereKey(allowed)).pluck('id')).toEqual([])
  })
})

it.skipIf(!postgresIntegration)('matches a PostgreSQL array primary key by its native text literal', async () => {
  const { db } = await openDatabase('postgres', { connectionName: 'secondary' })
  onTestFinished(holoRuntimeInternals.useGeneratedSchemaConnection('default'))
  await db.transaction(async tx => {
    await tx.queryCompiled({ sql: `CREATE TYPE pg_temp."order.status" AS ENUM ('a', 'b')`, source: 'schema' })
    await tx.queryCompiled({ sql: 'CREATE TEMP TABLE array_keys (code pg_temp."order.status"[] PRIMARY KEY, label text) ON COMMIT DROP', source: 'schema' })
    await tx.table('array_keys').insert([{ code: '{a}', label: 'first' }, { code: '{b}', label: 'second' }])
    const Item = defineModel('array_keys', { connectionName: 'secondary', primaryKey: 'code', timestamps: false })
    const allowed = Array<string>(257).fill('{a}')
    expect(await Item.query().whereKey(allowed).pluck('label')).toEqual(['first'])
    await tx.queryCompiled({ sql: 'SET LOCAL search_path TO pg_temp, public', source: 'query' })
    const definition = await holoRuntimeInternals.createSchemaReader(tx).readTable('array_keys')
    expect(definition).toBeDefined()
    const IntrospectedItem = defineModel(definition!, { connectionName: 'secondary', timestamps: false })
    expect(await IntrospectedItem.query().whereKey(allowed).pluck('label')).toEqual(['first'])
  })
})

it.skipIf(!mysqlIntegration)('matches only the requested BIGINT on an untyped MySQL model and redacts numeric keys', async () => {
  const statements: string[] = []
  const { db, schema } = await openDatabase('mysql', {
    connectionName: 'secondary',
    logger: { onQueryStart: entry => { statements.push(entry.source ?? '') } },
  })
  const name = `big_keys_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  await schema.createTable(name, table => { table.bigInteger('code').primaryKey(); table.string('label') })
  onTestFinished(() => schema.dropTable(name))
  onTestFinished(holoRuntimeInternals.useGeneratedSchemaConnection('default'))
  const Item = defineModel(name, { connectionName: 'secondary', primaryKey: 'code', timestamps: false })
  await db.table(name).insert([{ code: '9007199254740992', label: 'requested' }, { code: '9007199254740993', label: 'neighbor' }])
  const read = () => Item.query().whereKey(Array<string>(257).fill('9007199254740992')).pluck('label')
  await Item.query().whereKey('9007199254740992').pluck('label')
  statements.length = 0
  expect(await read()).toEqual(['requested'])
  expect(statements).toHaveLength(2)
  statements.length = 0
  expect(await read()).toEqual(['requested'])
  expect(statements).toHaveLength(1)
  const query = Item.query().whereKey(Array<number>(257).fill(123456789))
  expect(JSON.stringify(query.debug())).not.toContain('123456789')
})

it.skipIf(!postgresIntegration)('compares untyped PostgreSQL numeric keys without rounding them to the storage scale', async () => {
  const { db, schema } = await openDatabase('postgres', { connectionName: 'secondary' })
  const name = `numeric_keys_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  await schema.createTable(name, table => { table.decimal('code', 3, 1).primaryKey() })
  onTestFinished(() => schema.dropTable(name))
  onTestFinished(holoRuntimeInternals.useGeneratedSchemaConnection('default'))
  const Item = defineModel(name, { connectionName: 'secondary', primaryKey: 'code', timestamps: false })
  await db.table(name).insert({ code: '1.2' })
  expect(await Item.query().whereKey(Array<string>(257).fill('1.23')).exists()).toBe(false)
})

it.skipIf(!postgresIntegration)('matches PostgreSQL box keys with the native element delimiter', async () => {
  const { db } = await openDatabase('postgres', { connectionName: 'secondary' })
  onTestFinished(holoRuntimeInternals.useGeneratedSchemaConnection('default'))
  await db.transaction(async tx => {
    await tx.queryCompiled({ sql: 'CREATE TEMP TABLE box_keys (bounds box, label text) ON COMMIT DROP', source: 'schema' })
    const bounds = '(1,1),(0,0)'
    await tx.table('box_keys').insert([{ bounds, label: 'unit' }, { bounds: '(2,2),(0,0)', label: 'larger' }])
    const Box = defineModel('box_keys', { connectionName: 'secondary', primaryKey: 'bounds', timestamps: false })
    expect(await Box.query().whereKey(Array<string>(257).fill(bounds)).pluck('label')).toEqual(['unit'])
  })
})

it.skipIf(!postgresIntegration)('executes a rendered PostgreSQL key lookup under both string literal settings', async () => {
  const { db, schema } = await openDatabase('postgres')
  const name = `quoted_keys_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  await schema.createTable(name, table => { table.string('id').primaryKey() })
  onTestFinished(() => schema.dropTable(name))
  const keys = defineGeneratedTable(name, { id: column.string().primaryKey() })
  const Model = defineModel(keys, { timestamps: false })
  const id = 'a"b'
  await db.table(keys).insert({ id })
  const sql = Model.query().whereKey(Array<string>(257).fill(id)).select('id').toRawSql()
  await db.transaction(async tx => {
    for (const setting of ['on', 'off']) {
      await tx.queryCompiled({ sql: `SET LOCAL standard_conforming_strings = ${setting}`, source: 'query' })
      expect((await tx.queryCompiled({ sql, source: 'query' })).rows).toEqual([{ id }])
    }
  })
})
