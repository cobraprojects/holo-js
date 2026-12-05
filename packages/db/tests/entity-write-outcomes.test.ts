import { expect, it, onTestFinished } from 'vitest'
import { column, defineGeneratedTable, defineModel, ModelNotFoundException } from '../src'
import { integrationDrivers, openDatabase } from './support/database'

async function writeFixture(driver: 'sqlite' | 'postgres' | 'mysql', softDeletes = true) {
  const { db, schema, table } = await openDatabase(driver)
  const rows = defineGeneratedTable(`${table.tableName}_writes`, {
    id: column.integer().primaryKey(), name: column.string(), active: column.boolean(),
    deleted_at: column.timestamp().nullable(),
  })
  await schema.createTable(rows.tableName, table => {
    table.integer('id').primaryKey()
    table.string('name')
    table.boolean('active')
    table.timestamp('deleted_at').nullable()
  })
  onTestFinished(() => schema.dropTable(rows.tableName))
  const deletedAt = new Date('2026-01-01T00:00:00Z')
  await db.table(rows).insert([
    { id: 1, name: 'Original', active: false, deleted_at: deletedAt },
    { id: 2, name: 'Original', active: true, deleted_at: null },
  ])
  const events: string[] = []
  const Row = defineModel(rows, {
    softDeletes, fillable: ['name'], timestamps: false,
    globalScopes: { active: query => query.where('active', true) },
    events: {
      saving: () => { events.push('saving') },
      updating: () => { events.push('updating') },
      updated: () => { events.push('updated') },
      saved: () => { events.push('saved') },
      deleting: () => { events.push('deleting') },
      deleted: () => { events.push('deleted') },
      trashed: () => { events.push('trashed') },
      restoring: () => { events.push('restoring') },
      restored: () => { events.push('restored') },
      forceDeleting: () => { events.push('forceDeleting') },
      forceDeleted: () => { events.push('forceDeleted') },
    },
  })
  return { db, rows, Row, events, deletedAt }
}

const operations = ['update', 'save', 'delete', 'restore', 'forceDelete'] as const

it.each(operations)('rejects a scope-blocked entity %s without reporting success or changing persisted state', async operation => {
  const { db, rows, Row, events, deletedAt } = await writeFixture('sqlite')
  const entity = await Row.withoutGlobalScope('active').withTrashed().findOrFail(1)
  if (operation === 'save') entity.set('name', 'Updated')
  const result = operation === 'update' ? entity.update({ name: 'Updated' }) : entity[operation]()
  await expect(result).rejects.toBeInstanceOf(ModelNotFoundException)
  expect(await db.table(rows).where('id', 1).first()).toMatchObject({ name: 'Original', deleted_at: deletedAt })
  expect(entity.exists()).toBe(true)
  expect(entity.wasChanged()).toBe(false)
  expect(entity.get('deleted_at')).toEqual(deletedAt)
  expect(entity.getDirty()).toEqual(operation === 'save' || operation === 'update' ? { name: 'Updated' } : {})
  expect(events).toEqual(operation === 'save' || operation === 'update'
    ? ['saving', 'updating']
    : operation === 'restore' ? ['restoring']
      : operation === 'forceDelete' ? ['deleting', 'forceDeleting'] : ['deleting'])
})

it.each(operations)('rejects an entity %s when its stored row disappeared', async operation => {
  const { db, rows, Row, events } = await writeFixture('sqlite')
  if (operation === 'restore') await db.table(rows).where('id', 2).update({ deleted_at: new Date('2026-01-01') })
  const entity = await Row.withTrashed().findOrFail(2)
  await db.table(rows).where('id', 2).delete()
  if (operation === 'save') entity.set('name', 'Updated')
  const result = operation === 'update' ? entity.update({ name: 'Updated' }) : entity[operation]()
  await expect(result).rejects.toBeInstanceOf(ModelNotFoundException)
  expect(entity.exists()).toBe(true)
  expect(entity.wasChanged()).toBe(false)
  expect(events).not.toContain('saved')
  expect(events).not.toContain('deleted')
  expect(events).not.toContain('restored')
})

it('rejects a blocked hard delete without marking the entity deleted', async () => {
  const { db, rows, Row, events } = await writeFixture('sqlite', false)
  const entity = await Row.withoutGlobalScope('active').findOrFail(1)
  await expect(entity.delete()).rejects.toBeInstanceOf(ModelNotFoundException)
  expect(await db.table(rows).where('id', 1).count()).toBe(1)
  expect(entity.exists()).toBe(true)
  expect(events).toEqual(['deleting'])
})

it.each(integrationDrivers(['sqlite', 'postgres', 'mysql']))('accepts an update whose requested values already match storage on %s', async driver => {
  const { db, rows, Row, events } = await writeFixture(driver)
  const entity = await Row.findOrFail(2)
  await db.table(rows).where('id', 2).update({ name: 'Updated' })
  await entity.update({ name: 'Updated' })
  expect(entity.getDirty()).toEqual({})
  expect(await db.table(rows).where('id', 2).value('name')).toBe('Updated')
  expect(events).toEqual(['saving', 'updating', 'updated', 'saved'])
})

it('retains dirty state after a blocked save inside a caller transaction and permits an authorized retry', async () => {
  const { db, rows, Row, events } = await writeFixture('sqlite')
  const entity = await Row.withoutGlobalScope('active').withTrashed().findOrFail(1)
  await db.transaction(async () => {
    await expect(entity.update({ name: 'Updated' })).rejects.toBeInstanceOf(ModelNotFoundException)
    expect(entity.getDirty()).toEqual({ name: 'Updated' })
    await db.table(rows).where('id', 1).update({ active: true })
    await entity.save()
  })
  expect(await db.table(rows).where('id', 1).value('name')).toBe('Updated')
  expect(entity.getDirty()).toEqual({})
  expect(events).toEqual(['saving', 'updating', 'saving', 'updating', 'updated', 'saved'])
})

it('rejects a database-suppressed update when the scoped row does not hold the requested values', async () => {
  const { db, rows, Row, events } = await writeFixture('sqlite')
  await db.executeCompiled({ sql: `CREATE TRIGGER ignore_name_update BEFORE UPDATE OF name ON ${rows.tableName} BEGIN SELECT RAISE(IGNORE); END`, source: 'schema' })
  const entity = await Row.findOrFail(2)
  await expect(entity.update({ name: 'Updated' })).rejects.toBeInstanceOf(ModelNotFoundException)
  expect(await db.table(rows).where('id', 2).value('name')).toBe('Original')
  expect(entity.getDirty()).toEqual({ name: 'Updated' })
  expect(events).toEqual(['saving', 'updating'])
})

it.each(['plain', 'qualified'] as const)('accepts a zero-row update when a %s nested JSON object already matches storage', async qualification => {
  const { db, table } = await openDatabase('sqlite')
  const Row = defineModel(table, { timestamps: false, fillable: ['id', 'name', 'settings'] })
  const entity = await Row.create({ id: 1, name: 'Original', settings: { profile: { name: 'Ada' } } })
  await db.executeCompiled({ sql: `CREATE TRIGGER ignore_settings_update BEFORE UPDATE OF settings ON ${table.tableName} BEGIN SELECT RAISE(IGNORE); END`, source: 'schema' })
  const path = qualification === 'qualified' ? `${table.tableName}.settings->profile` : 'settings->profile'
  entity.forceFill({ [path]: { name: 'Ada' } })
  await entity.save()
  expect(entity.getDirty()).toEqual({})
  expect((await Row.findOrFail(1)).get('settings')).toEqual({ profile: { name: 'Ada' } })
})

it.each([
  { stored: ['Ada', 'Grace'], requested: ['Ada', 'Grace'], matches: true },
  { stored: ['Ada', 'Grace'], requested: ['Ada'], matches: false },
  { stored: { name: 'Ada', role: 'admin' }, requested: { name: 'Ada' }, matches: false },
  { stored: { joined: '2026-01-01T00:00:00.000Z' }, requested: { joined: new Date('2026-01-01') }, matches: true },
])('requires an exact nested JSON match after a zero-row update: $requested', async ({ stored, requested, matches }) => {
  const { db, table } = await openDatabase('sqlite')
  const Row = defineModel(table, { timestamps: false, fillable: ['id', 'name', 'settings'] })
  const entity = await Row.create({ id: 1, name: 'Original', settings: { profile: stored } })
  await db.executeCompiled({ sql: `CREATE TRIGGER ignore_settings_update BEFORE UPDATE OF settings ON ${table.tableName} BEGIN SELECT RAISE(IGNORE); END`, source: 'schema' })
  const path = ['settings', 'profile'].join('->')
  entity.forceFill({ [path]: requested })
  if (matches) {
    await entity.save()
    expect(entity.getDirty()).toEqual({})
  } else {
    await expect(entity.save()).rejects.toBeInstanceOf(ModelNotFoundException)
    expect(entity.getDirty()).toEqual({ [path]: requested })
  }
  expect((await Row.findOrFail(1)).get('settings')).toEqual({ profile: stored })
})

it('rejects a suppressed update whose requested text only matches under the column collation', async () => {
  const { db, table, schema } = await openDatabase('sqlite')
  const rows = defineGeneratedTable(`${table.tableName}_collated`, { id: column.integer().primaryKey(), name: column.string() })
  await db.executeCompiled({ sql: `CREATE TABLE ${rows.tableName} (id INTEGER PRIMARY KEY, name TEXT COLLATE NOCASE NOT NULL)`, source: 'schema' })
  onTestFinished(() => schema.dropTable(rows.tableName))
  const Row = defineModel(rows, { timestamps: false, fillable: ['id', 'name'] })
  const entity = await Row.create({ id: 1, name: 'alpha' })
  await db.executeCompiled({ sql: `CREATE TRIGGER ignore_collated_update BEFORE UPDATE OF name ON ${rows.tableName} BEGIN SELECT RAISE(IGNORE); END`, source: 'schema' })
  await expect(entity.update({ name: 'ALPHA' })).rejects.toBeInstanceOf(ModelNotFoundException)
  expect(entity.getDirty()).toEqual({ name: 'ALPHA' })
  expect((await Row.findOrFail(1)).get('name')).toBe('alpha')
})
