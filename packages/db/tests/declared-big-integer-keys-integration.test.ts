import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { DB, HydrationError, column, configureDB, createConnectionManager, defineGeneratedTable, defineModel, resetDB } from '../src'
import { openDatabase } from './support/database'

const drivers = [
  'sqlite',
  ...(process.env.HOLO_POSTGRES_INTEGRATION === '1' ? ['postgres' as const] : []),
  ...(process.env.HOLO_MYSQL_INTEGRATION === '1' ? ['mysql' as const] : []),
] as const

const UNSAFE_KEY = '9007199254740993'

async function openUnsafeKeyTable(driver: typeof drivers[number]) {
  const { schema, adapter, db } = await openDatabase(driver)
  const name = `unsafe_keys_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  await schema.createTable(name, (table) => {
    table.id()
    table.string('name')
  })
  await DB.table(name).insert({ id: UNSAFE_KEY, name: 'seed' })
  if (driver === 'postgres') await adapter.query(`SELECT setval(pg_get_serial_sequence('${name}', 'id'), ${UNSAFE_KEY})`)
  return { schema, db, name, counted: defineGeneratedTable(name, { id: column.id(), name: column.string() }) }
}

describe.each(drivers)('id() keys beyond the safe integer range on %s', (driver) => {
  afterEach(() => {
    resetDB()
  })

  it('matches only the requested large integer key in a compact list', async () => {
    const { schema, name, counted } = await openUnsafeKeyTable(driver)
    try {
      await DB.table(name).insert({ id: '9007199254740992', name: 'neighbor' })
      const Counted = defineModel(counted, { timestamps: false })
      const keys = [UNSAFE_KEY, ...Array.from({ length: 256 }, (_, index) => index + 1)]

      const query = Counted.query().whereKey(keys)
      expect(await query.count()).toBe(1)
      expect(await query.where('name', 'seed').exists()).toBe(true)
    } finally {
      await schema.dropTable(name)
    }
  })

  it.skipIf(driver === 'postgres')('matches the exact binary value of a numeric key in a large list', async () => {
    const { schema, name, counted } = await openUnsafeKeyTable(driver)
    try {
      await DB.table(name).insert([
        { id: '1000000000000000128', name: 'exact' },
        { id: '1000000000000000100', name: 'rounded' },
      ])
      const Counted = defineModel(counted, { timestamps: false })
      const key = Number('1000000000000000128')
      const keys = [key, ...Array.from({ length: 33_000 }, (_, index) => index)]
      expect(await Counted.query().whereKey(keys).where('name', 'exact').exists()).toBe(true)
      expect(await Counted.query().whereKey(keys).count()).toBe(1)
    } finally {
      await schema.dropTable(name)
    }
  })

  it('throws HydrationError when a model reads or creates one, and rolls the create back', async () => {
    const { schema, name, counted } = await openUnsafeKeyTable(driver)
    try {
      const Counted = defineModel(counted, { fillable: ['name'], timestamps: false })

      await expect(Counted.where('name', 'seed').first()).rejects.toThrow(HydrationError)
      await expect(Counted.all()).rejects.toThrow(HydrationError)
      await expect(Counted.create({ name: 'next' })).rejects.toThrow(HydrationError)
      expect(await DB.table(name).pluck('name')).toEqual(['seed'])
    } finally {
      await schema.dropTable(name)
    }
  })

  it('throws HydrationError when DB.table() reads one through a table definition', async () => {
    const { schema, name, counted } = await openUnsafeKeyTable(driver)
    try {
      await expect(DB.table(counted).where('name', 'seed').first()).rejects.toThrow(HydrationError)
      await expect(DB.table(counted).pluck('id')).rejects.toThrow(HydrationError)
      expect(await DB.table(counted).insertGetId({ name: 'next' })).toBe('9007199254740994')
    } finally {
      await schema.dropTable(name)
    }
  })

  it('throws HydrationError for an unqualified column of a joined table definition', async () => {
    const { schema, name, counted } = await openUnsafeKeyTable(driver)
    const labels = `${name}_labels`
    await schema.createTable(labels, (table) => {
      table.string('title')
      table.bigInteger('owner_id')
    })
    try {
      const labelled = defineGeneratedTable(labels, { title: column.string(), owner_id: column.bigInteger() })
      await DB.table(labels).insert({ title: 'a', owner_id: UNSAFE_KEY })
      const joined = () => DB.table(counted).join(labelled, `${name}.id`, '=', `${labels}.owner_id`)

      await expect(joined().select('id').first()).rejects.toThrow(HydrationError)
      await expect(joined().first()).rejects.toThrow(HydrationError)
    } finally {
      await schema.dropTable(labels)
      await schema.dropTable(name)
    }
  })

  it('reads it as its exact text through an untyped model and a table name', async () => {
    const { schema, db, name } = await openUnsafeKeyTable(driver)
    try {
      configureDB(createConnectionManager({ defaultConnection: 'default', connections: { default: db, analytics: db } }))
      const Counted = defineModel(name, { connectionName: 'analytics', fillable: ['name'], timestamps: false })

      expect((await Counted.where('name', 'seed').firstOrFail()).get('id')).toBe(UNSAFE_KEY)
      expect(await DB.table(name).where('name', 'seed').value('id')).toBe(UNSAFE_KEY)
      expect((await Counted.create({ name: 'next' })).get('id')).toBe('9007199254740994')
    } finally {
      await schema.dropTable(name)
    }
  })
})
