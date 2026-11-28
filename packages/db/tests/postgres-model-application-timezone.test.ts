import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { configureConfigRuntime, resetConfigRuntime } from '@holo-js/config'
import { createPostgresAdapter } from '@holo-js/db-postgres'
import { column, configureDB, createConnectionManager, createDatabase, createDialect, defineGeneratedTable, defineModel, resetDB } from '../src'
import { postgresTestConnection } from './support/database'

async function withAppTimezone<T>(timeZone: string, callback: () => Promise<T>): Promise<T> {
  const previousTimeZone = process.env.TZ
  configureConfigRuntime({ app: { timezone: timeZone } } as never)
  process.env.TZ = 'Asia/Tokyo'
  try {
    return await callback()
  } finally {
    resetConfigRuntime()
    if (previousTimeZone === undefined) delete process.env.TZ
    else process.env.TZ = previousTimeZone
  }
}

describe.skipIf(process.env.HOLO_POSTGRES_INTEGRATION !== '1')('@holo-js/db-postgres Date writes in app.timezone', () => {
  it('matches only the requested instant in a large timestamp key list during a clock rollback', async () => {
    await withAppTimezone('America/New_York', async () => {
      const adapter = createPostgresAdapter({ config: { ...postgresTestConnection(), options: '-c timezone=America/New_York' } })
      const table = `holo_pg_keys_${randomUUID().replaceAll('-', '')}`
      try {
        await adapter.execute(`CREATE TABLE ${table} (at TIMESTAMPTZ PRIMARY KEY, label TEXT NOT NULL)`)
        await adapter.execute(`INSERT INTO ${table} VALUES ('2025-11-02 01:30-04', 'first'), ('2025-11-02 01:30-05', 'second')`)
        configureDB(createConnectionManager({ defaultConnection: 'default', connections: { default: { adapter, dialect: createDialect('postgres') } } }))
        const Slot = defineModel(defineGeneratedTable(table, { at: column.timestamp().primaryKey(), label: column.string() }), { timestamps: false })
        const key = '2025-11-02T01:30:00-04:00'
        expect(await Slot.query().whereKey(Array.from({ length: 257 }, () => key)).pluck('label')).toEqual(['first'])
      } finally {
        resetDB()
        await adapter.execute(`DROP TABLE IF EXISTS ${table}`)
        await adapter.disconnect()
      }
    })
  })

  it('renders a large text key lookup as executable SQL with its original key values', async () => {
    const table = `holo_pg_text_keys_${randomUUID().replaceAll('-', '')}`
    const adapter = createPostgresAdapter({ config: postgresTestConnection() })
    try {
      await adapter.execute(`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`)
      const key = "comma, brace} quote'\" slash\\"
      await adapter.execute(`INSERT INTO ${table} VALUES ($1), ('NULL')`, [key])
      configureDB(createConnectionManager({ defaultConnection: 'default', connections: { default: { adapter, dialect: createDialect('postgres') } } }))
      const Item = defineModel(defineGeneratedTable(table, { id: column.string().primaryKey() }), { timestamps: false })
      const keys = [null, key, ...Array.from({ length: 255 }, (_, index) => String(index))]
      expect((await adapter.query(Item.query().whereKey(keys).toRawSql())).rows).toEqual([{ id: key }])
    } finally {
      resetDB()
      await adapter.execute(`DROP TABLE IF EXISTS ${table}`)
      await adapter.disconnect()
    }
  })

  it('writes Date values through a typed model as app.timezone wall-clock time and reads back the same instant', async () => {
    await withAppTimezone('America/New_York', async () => {
      const adapter = createPostgresAdapter({ config: { ...postgresTestConnection(), max: 2 } })
      const table = `holo_pg_model_${randomUUID().replaceAll('-', '')}`
      try {
        await adapter.execute(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, day DATE NOT NULL, at TIMESTAMP NOT NULL, instant TIMESTAMPTZ NOT NULL)`)
        configureDB(createConnectionManager({ defaultConnection: 'default', connections: { default: { adapter, dialect: createDialect('postgres') } } }))
        const typed = defineGeneratedTable(table, { id: column.integer(), day: column.date(), at: column.timestamp(), instant: column.timestamp() })
        const Model = defineModel(typed, { primaryKey: 'id', timestamps: false, fillable: ['id', 'day', 'at', 'instant'] })
        const value = new Date('2026-11-15T03:30:00Z')
        await Model.create({ id: 1, day: value, at: value, instant: value })

        expect((await adapter.query<{ day: string, at: string, seconds: number }>(
          `SELECT to_char(day, 'YYYY-MM-DD') AS day, to_char(at, 'YYYY-MM-DD HH24:MI:SS') AS at, EXTRACT(EPOCH FROM instant)::float8 AS seconds FROM ${table} WHERE id = 1`,
        )).rows).toEqual([{ day: '2026-11-14', at: '2026-11-14 22:30:00', seconds: value.getTime() / 1000 }])

        const stored = await Model.find(1)
        expect(stored!.at).toEqual(value)
        expect(stored!.instant).toEqual(value)

        const next = new Date('2026-11-16T12:00:00Z')
        await Model.query().where('id', 1).update({ at: next, instant: next })
        expect((await adapter.query<{ at: string, seconds: number }>(
          `SELECT to_char(at, 'YYYY-MM-DD HH24:MI:SS') AS at, EXTRACT(EPOCH FROM instant)::float8 AS seconds FROM ${table} WHERE id = 1`,
        )).rows).toEqual([{ at: '2026-11-16 07:00:00', seconds: next.getTime() / 1000 }])
        expect((await Model.find(1))!.at).toEqual(next)

        const entity = await Model.find(1)
        const later = new Date('2026-11-17T12:00:00Z')
        entity!.forceFill({ at: later, instant: later })
        await entity!.save()
        expect((await adapter.query<{ at: string, seconds: number }>(
          `SELECT to_char(at, 'YYYY-MM-DD HH24:MI:SS') AS at, EXTRACT(EPOCH FROM instant)::float8 AS seconds FROM ${table} WHERE id = 1`,
        )).rows).toEqual([{ at: '2026-11-17 07:00:00', seconds: later.getTime() / 1000 }])
        expect((await Model.find(1))!.at).toEqual(later)
      } finally {
        resetDB()
        await adapter.execute(`DROP TABLE IF EXISTS ${table}`)
        await adapter.disconnect()
      }
    })
  })

  it.each([
    '2025-02-30T03:04:05Z',
    '2025-04-31T00:00:00+02:00',
  ])('rejects zoned text with an impossible calendar value (%s) instead of writing a different instant', async (value) => {
    await withAppTimezone('America/New_York', async () => {
      const adapter = createPostgresAdapter({ config: { ...postgresTestConnection(), max: 2 } })
      const table = `holo_pg_invalid_${randomUUID().replaceAll('-', '')}`
      try {
        await adapter.execute(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, at TIMESTAMP NOT NULL)`)
        configureDB(createConnectionManager({ defaultConnection: 'default', connections: { default: { adapter, dialect: createDialect('postgres') } } }))
        const typed = defineGeneratedTable(table, { id: column.integer(), at: column.timestamp() })
        const Model = defineModel(typed, { primaryKey: 'id', timestamps: false, fillable: ['id', 'at'] })

        await expect(Model.create({ id: 1, at: value } as never)).rejects.toThrow()
        expect((await adapter.query<{ count: string }>(`SELECT COUNT(*) AS count FROM ${table}`)).rows).toEqual([{ count: '0' }])
      } finally {
        resetDB()
        await adapter.execute(`DROP TABLE IF EXISTS ${table}`)
        await adapter.disconnect()
      }
    })
  })

  it('writes an end-of-day zoned value as the instant it names, and rejects a leap second', async () => {
    await withAppTimezone('America/New_York', async () => {
      const adapter = createPostgresAdapter({ config: { ...postgresTestConnection(), max: 2 } })
      const table = `holo_pg_eod_${randomUUID().replaceAll('-', '')}`
      try {
        await adapter.execute(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, at TIMESTAMP NOT NULL)`)
        configureDB(createConnectionManager({ defaultConnection: 'default', connections: { default: { adapter, dialect: createDialect('postgres') } } }))
        const typed = defineGeneratedTable(table, { id: column.integer(), at: column.timestamp() })
        const Model = defineModel(typed, { primaryKey: 'id', timestamps: false, fillable: ['id', 'at'] })

        await Model.create({ id: 1, at: '2025-01-02T24:00:00Z' } as never)
        expect((await adapter.query<{ at: string }>(`SELECT to_char(at, 'YYYY-MM-DD HH24:MI:SS') AS at FROM ${table} WHERE id = 1`)).rows)
          .toEqual([{ at: '2025-01-02 19:00:00' }])

        await expect(Model.create({ id: 2, at: '2025-01-02T03:04:60Z' } as never)).rejects.toThrow('Leap second')
        expect((await adapter.query<{ count: string }>(`SELECT COUNT(*) AS count FROM ${table}`)).rows).toEqual([{ count: '1' }])
      } finally {
        resetDB()
        await adapter.execute(`DROP TABLE IF EXISTS ${table}`)
        await adapter.disconnect()
      }
    })
  })

  it('keeps microseconds from explicitly zoned text written through a typed model', async () => {
    await withAppTimezone('America/New_York', async () => {
      const adapter = createPostgresAdapter({ config: { ...postgresTestConnection(), max: 2 } })
      const table = `holo_pg_micro_${randomUUID().replaceAll('-', '')}`
      try {
        await adapter.execute(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, at TIMESTAMP NOT NULL, instant TIMESTAMPTZ NOT NULL)`)
        configureDB(createConnectionManager({ defaultConnection: 'default', connections: { default: { adapter, dialect: createDialect('postgres') } } }))
        const typed = defineGeneratedTable(table, { id: column.integer(), at: column.timestamp(), instant: column.timestamp() })
        const Model = defineModel(typed, { primaryKey: 'id', timestamps: false, fillable: ['id', 'at', 'instant'] })
        await Model.create({ id: 1, at: '2026-11-15T03:30:00.123456Z', instant: '2026-11-15T03:30:00.123456Z' } as never)

        expect((await adapter.query<{ at: string, instant: string }>(
          `SELECT to_char(at, 'YYYY-MM-DD HH24:MI:SS.US') AS at, to_char(instant AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS instant FROM ${table} WHERE id = 1`,
        )).rows).toEqual([{ at: '2026-11-14 22:30:00.123456', instant: '2026-11-15 03:30:00.123456' }])
      } finally {
        resetDB()
        await adapter.execute(`DROP TABLE IF EXISTS ${table}`)
        await adapter.disconnect()
      }
    })
  })

  it('matches and stores Date query values as app.timezone wall-clock time through the query builder', async () => {
    await withAppTimezone('America/New_York', async () => {
      const adapter = createPostgresAdapter({ config: { ...postgresTestConnection(), max: 2 } })
      const db = createDatabase({ adapter, dialect: createDialect('postgres') })
      const table = `holo_pg_query_${randomUUID().replaceAll('-', '')}`
      try {
        await adapter.execute(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, at TIMESTAMP NOT NULL)`)
        const value = new Date('2026-11-15T12:00:00Z')
        await db.table(table).insert({ id: 1, at: value })

        expect((await adapter.query<{ at: string }>(`SELECT to_char(at, 'YYYY-MM-DD HH24:MI:SS') AS at FROM ${table} WHERE id = 1`)).rows)
          .toEqual([{ at: '2026-11-15 07:00:00' }])
        expect((await db.table(table).where('at', '=', value).pluck('id')))
          .toEqual([1])
      } finally {
        await adapter.execute(`DROP TABLE IF EXISTS ${table}`)
        await db.disconnect()
      }
    })
  })
})
