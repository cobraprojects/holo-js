import { randomUUID } from 'node:crypto'
import { describe, expect, it, onTestFinished } from 'vitest'
import { configureCacheRuntime, resetCacheRuntime } from '../../cache/src'
import { DB, clearGeneratedTables, column, registerGeneratedTables } from '../src'
import { defineTable } from './support/internal'
import { openDatabase, postgresIntegration } from './support/database'

type Driver = 'sqlite' | 'postgres' | 'mysql'

async function createTickets(driver: Driver) {
  const { schema, adapter } = await openDatabase(driver)
  const name = `tickets_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  configureCacheRuntime({ config: { default: 'memory', drivers: { memory: { driver: 'memory' } } } })
  registerGeneratedTables({ tickets: defineTable(name, { ticket_no: column.id(), label: column.string() }) })
  await schema.createTable(name, (table) => {
    table.id('ticket_no')
    table.string('label')
  })
  onTestFinished(async () => {
    clearGeneratedTables()
    resetCacheRuntime()
    await schema.dropTable(name)
  })
  await DB.table(name).insert({ ticket_no: 1, label: 'first' })
  return {
    cachedLabel: async (ticketNo: number) => (await DB.table(name).where('ticket_no', ticketNo).cache(60).first())?.label,
    update: (ticketNo: number, values: Record<string, unknown>) => DB.table(name).where('ticket_no', ticketNo).update(values),
    increment: (ticketNo: number, amount: number) => DB.table(name).where('ticket_no', ticketNo).increment('ticket_no', amount),
    insertBehindTheCache: (ticketNo: number, label: string) => adapter.execute(`INSERT INTO ${name} (ticket_no, label) VALUES (${ticketNo}, '${label}')`),
  }
}

async function createSeats(driver: Driver) {
  const { schema } = await openDatabase(driver)
  const name = `seats_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  configureCacheRuntime({ config: { default: 'memory', drivers: { memory: { driver: 'memory' } } } })
  registerGeneratedTables({
    seats: defineTable(name, {
      row_no: column.integer().primaryKey(),
      seat_no: column.integer().primaryKey(),
      label: column.string(),
    }),
  })
  await schema.createTable(name, (table) => {
    table.integer('row_no')
    table.integer('seat_no')
    table.string('label')
    table.primary(['row_no', 'seat_no'])
  })
  onTestFinished(async () => {
    clearGeneratedTables()
    resetCacheRuntime()
    await schema.dropTable(name)
  })
  await DB.table(name).insert({ row_no: 1, seat_no: 1, label: 'aisle' })
  return {
    cachedLabel: async (rowNo: number, seatNo: number) => (await DB.table(name).where('row_no', rowNo).where('seat_no', seatNo).cache(60).first())?.label,
    update: (rowNo: number, seatNo: number, values: Record<string, unknown>) => DB.table(name).where('row_no', rowNo).where('seat_no', seatNo).update(values),
  }
}

function registerUpdateKeyScenarios(driver: Driver) {
  it('refreshes cached reads of the old and new key after an update changes the primary key', async () => {
    const tickets = await createTickets(driver)
    expect(await tickets.cachedLabel(1)).toBe('first')
    expect(await tickets.cachedLabel(9)).toBeUndefined()

    await tickets.update(1, { ticket_no: 9 })

    expect(await tickets.cachedLabel(1)).toBeUndefined()
    expect(await tickets.cachedLabel(9)).toBe('first')
  })

  it('keeps an unrelated cached read by key after an update changes the primary key', async () => {
    const tickets = await createTickets(driver)
    expect(await tickets.cachedLabel(5)).toBeUndefined()
    await tickets.insertBehindTheCache(5, 'outside')

    await tickets.update(1, { ticket_no: 9 })

    expect(await tickets.cachedLabel(5)).toBeUndefined()
  })

  it('keeps an unrelated cached read by key after an update that does not touch the primary key', async () => {
    const tickets = await createTickets(driver)
    expect(await tickets.cachedLabel(1)).toBe('first')
    expect(await tickets.cachedLabel(5)).toBeUndefined()
    await tickets.insertBehindTheCache(5, 'outside')

    await tickets.update(1, { label: 'renamed' })

    expect(await tickets.cachedLabel(1)).toBe('renamed')
    expect(await tickets.cachedLabel(5)).toBeUndefined()
  })

  it('refreshes a cached read of the new key after incrementing the primary key', async () => {
    const tickets = await createTickets(driver)
    expect(await tickets.cachedLabel(9)).toBeUndefined()

    await tickets.increment(1, 8)

    expect(await tickets.cachedLabel(1)).toBeUndefined()
    expect(await tickets.cachedLabel(9)).toBe('first')
  })

  it('refreshes a cached read of the new composite key after an update changes one key column', async () => {
    const seats = await createSeats(driver)
    expect(await seats.cachedLabel(1, 4)).toBeUndefined()

    await seats.update(1, 1, { seat_no: 4 })

    expect(await seats.cachedLabel(1, 1)).toBeUndefined()
    expect(await seats.cachedLabel(1, 4)).toBe('aisle')
  })
}

describe('update cache invalidation by primary key on sqlite', () => {
  registerUpdateKeyScenarios('sqlite')
})

describe.skipIf(process.env.HOLO_POSTGRES_INTEGRATION !== '1')('update cache invalidation by primary key on postgres', () => {
  registerUpdateKeyScenarios('postgres')
})

describe.skipIf(process.env.HOLO_MYSQL_INTEGRATION !== '1')('update cache invalidation by primary key on mysql', () => {
  registerUpdateKeyScenarios('mysql')
})

it.skipIf(!postgresIntegration)('refreshes a cached UUID list after a PostgreSQL update uses another spelling', async () => {
  const { db, schema } = await openDatabase('postgres')
  const name = `uuid_keys_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const table = defineTable(name, { id: column.uuid().primaryKey(), label: column.string() })
  await schema.createTable(name, columns => { columns.uuid('id').primaryKey(); columns.string('label') })
  configureCacheRuntime({ config: { default: 'memory', drivers: { memory: { driver: 'memory' } } } })
  onTestFinished(async () => {
    resetCacheRuntime()
    await schema.dropTable(name)
  })
  const id = 'abcdef01-2345-6789-abcd-ef0123456789'
  await db.table(table).insert({ id, label: 'first' })
  const read = () => db.table(table).whereIn('id', [id.toUpperCase()]).cache(60).value('label')
  expect(await read()).toBe('first')
  await db.table(table).where('id', id).update({ label: 'changed' })
  expect(await read()).toBe('changed')
})

it.skipIf(!postgresIntegration)('refreshes a cached timestamp after a PostgreSQL list update binds a Date', async () => {
  const { db, schema } = await openDatabase('postgres')
  const name = `time_keys_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const table = defineTable(name, { id: column.timestamp().primaryKey(), label: column.string() })
  await schema.createTable(name, columns => { columns.timestamp('id').primaryKey(); columns.string('label') })
  configureCacheRuntime({ config: { default: 'memory', drivers: { memory: { driver: 'memory' } } } })
  onTestFinished(async () => {
    resetCacheRuntime()
    await schema.dropTable(name)
  })
  const stamp = '2025-01-01 00:00:00+00'
  await db.table(name).insert({ id: stamp, label: 'first' })
  const read = () => db.table(name).where('id', stamp).cache(60).value('label')
  expect(await read()).toBe('first')
  await db.table(table).whereIn('id', [new Date('2025-01-01T00:00:00Z')]).update({ label: 'changed' })
  expect(await read()).toBe('changed')
})

it.skipIf(!postgresIntegration).each([
  { type: 'text', parameter: Buffer.from('abc') },
  { type: 'char(4)', parameter: 'abc ' },
])('refreshes a cached PostgreSQL $type lookup after an equivalent key is updated', async ({ type, parameter }) => {
  const { db, schema } = await openDatabase('postgres')
  const name = `text_keys_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const table = defineTable(name, { id: column.text().primaryKey(), label: column.string() })
  await db.queryCompiled({ sql: `CREATE TABLE ${name} (id ${type} PRIMARY KEY, label text)`, source: 'schema' })
  configureCacheRuntime({ config: { default: 'memory', drivers: { memory: { driver: 'memory' } } } })
  onTestFinished(async () => {
    resetCacheRuntime()
    await schema.dropTable(name)
  })
  await db.table(table).insert({ id: 'abc', label: 'first' })
  const read = () => db.table(table).whereIn('id', [parameter]).cache(60).value('label')
  expect(await read()).toBe('first')
  await db.table(table).where('id', 'abc').update({ label: 'changed' })
  expect(await read()).toBe('changed')
})
