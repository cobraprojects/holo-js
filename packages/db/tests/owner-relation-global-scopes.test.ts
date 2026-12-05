import { expect, expectTypeOf, it } from 'vitest'
import { belongsTo, belongsToMany, column, defineGeneratedTable, defineModel, hasMany, hasManyThrough, hasOne, hasOneThrough, holoRuntimeInternals, latestMorphOne, latestOfMany, morphMany, morphOne, morphedByMany, morphToMany, scopeRelation } from '../src'
import { openDatabase } from './support/database'

it('removes a named scope while retaining owner and earlier tenant restrictions', async () => {
  const { db, schema, table } = await openDatabase('sqlite')
  const rows = defineGeneratedTable('scoped_rows', {
    id: column.string().primaryKey(), ownerId: column.integer(), tenantId: column.string(),
    active: column.boolean(), deletedAt: column.timestamp().nullable(),
  })
  await schema.createTable(rows.tableName, table => {
    table.string('id').primaryKey()
    table.integer('ownerId')
    table.string('tenantId')
    table.boolean('active')
    table.timestamp('deletedAt').nullable()
  })
  await db.table(table).insert({ id: 1, name: 'owner' })
  await db.table(rows).insert([
    { id: 'active', ownerId: 1, tenantId: 'one', active: true, deletedAt: null },
    { id: 'deleted', ownerId: 1, tenantId: 'one', active: true, deletedAt: new Date() },
    { id: 'inactive', ownerId: 1, tenantId: 'one', active: false, deletedAt: new Date() },
    { id: 'foreign', ownerId: 2, tenantId: 'one', active: false, deletedAt: null },
    { id: 'tenant', ownerId: 1, tenantId: 'two', active: false, deletedAt: null },
  ])
  const Row = defineModel(rows, { softDeletes: true, deletedAtColumn: 'deletedAt', globalScopes: { active: query => query.where('active', true) } })
  const Owner = defineModel(table, { relations: { rows: hasMany(() => Row, 'ownerId') } })
  const owner = await Owner.findOrFail(1)
  const expected = ['active', 'deleted', 'inactive']
  expect(await Row.query().withoutGlobalScope('active').withTrashed().where('ownerId', 1).where('tenantId', 'one').orderBy('id').pluck('id')).toEqual(expected)
  const query = (await holoRuntimeInternals.relationQuery(owner, 'rows')).where('tenantId', 'one')
  expect(await query.withoutGlobalScope('active').withTrashed().orderBy('id').pluck('id')).toEqual(expected)
  expect(await query.withTrashed().withoutGlobalScopes().orderBy('id').pluck('id')).toEqual(expected)
  expect(await query.onlyTrashed().withoutGlobalScopes().orderBy('id').pluck('id')).toEqual(['deleted', 'inactive'])
  expect(await query.withoutGlobalScopes().orderBy('id').pluck('id')).toEqual(['active'])
  expect(await query.withoutGlobalScopes().onlyTrashed().orderBy('id').pluck('id')).toEqual(['deleted', 'inactive'])
})

async function scopeFixture() {
  const { db, schema, table } = await openDatabase('sqlite', { connectionName: 'owner-scopes' })
  const rows = defineGeneratedTable('relation_scope_rows', {
    id: column.integer().primaryKey(), ownerId: column.integer(), tenant: column.string(),
    active: column.boolean(), visible: column.boolean(), kind: column.string(),
  })
  const links = defineGeneratedTable('relation_scope_links', {
    id: column.integer().primaryKey(), ownerId: column.integer(), rowId: column.integer(), kind: column.string(), allowed: column.boolean(),
  })
  await schema.createTable(rows.tableName, table => {
    table.integer('id').primaryKey()
    table.integer('ownerId')
    table.string('tenant')
    table.boolean('active')
    table.boolean('visible')
    table.string('kind')
  })
  await schema.createTable(links.tableName, table => {
    table.integer('id').primaryKey()
    table.integer('ownerId')
    table.integer('rowId')
    table.string('kind')
    table.boolean('allowed')
  })
  await db.table(table).insert({ id: 1, name: 'owner' })
  await db.table(rows).insert([
    { id: 1, ownerId: 1, tenant: 'one', active: true, visible: true, kind: 'owner' },
    { id: 2, ownerId: 1, tenant: 'one', active: false, visible: true, kind: 'owner' },
    { id: 3, ownerId: 2, tenant: 'one', active: false, visible: true, kind: 'owner' },
    { id: 4, ownerId: 1, tenant: 'two', active: false, visible: true, kind: 'owner' },
    { id: 5, ownerId: 1, tenant: 'one', active: false, visible: true, kind: 'other' },
    { id: 6, ownerId: 1, tenant: 'one', active: false, visible: false, kind: 'owner' },
    { id: 7, ownerId: 1, tenant: 'one', active: false, visible: true, kind: 'owner' },
  ])
  await db.table(links).insert([
    { id: 1, ownerId: 1, rowId: 1, kind: 'owner', allowed: true },
    { id: 2, ownerId: 1, rowId: 2, kind: 'owner', allowed: true },
    { id: 3, ownerId: 2, rowId: 3, kind: 'owner', allowed: true },
    { id: 4, ownerId: 1, rowId: 4, kind: 'owner', allowed: true },
    { id: 5, ownerId: 1, rowId: 5, kind: 'other', allowed: true },
    { id: 6, ownerId: 1, rowId: 6, kind: 'owner', allowed: true },
    { id: 7, ownerId: 1, rowId: 7, kind: 'owner', allowed: false },
  ])
  const Row = defineModel(rows, {
    connectionName: 'owner-scopes', morphClass: 'owner', fillable: ['active'],
    globalScopes: { active: query => query.where('active', true), visible: query => query.where('visible', true) },
  })
  const Link = defineModel(links, { globalScopes: { allowed: query => query.where('allowed', true) } })
  const Owner = defineModel(table, {
    connectionName: 'owner-scopes', morphClass: 'owner',
    relations: {
      many: scopeRelation(hasMany(() => Row, 'ownerId'), query => query.where('id', '!=', 7)),
      one: scopeRelation(hasOne(() => Row, 'ownerId'), query => query.where('id', '!=', 7)),
      morphs: scopeRelation(morphMany(() => Row, 'subject', 'kind', 'ownerId'), query => query.where('id', '!=', 7)),
      morph: scopeRelation(morphOne(() => Row, 'subject', 'kind', 'ownerId'), query => query.where('id', '!=', 7)),
      belongs: belongsTo(() => Row, 'id'),
      latest: latestOfMany(() => Row, 'ownerId'),
      latestMorph: latestMorphOne(() => Row, 'subject', 'id', 'kind', 'ownerId'),
      through: hasManyThrough(() => Row, () => Link, 'ownerId', 'id', 'id', 'rowId'),
      oneThrough: hasOneThrough(() => Row, () => Link, 'ownerId', 'id', 'id', 'rowId'),
      linked: belongsToMany(() => Row, links, 'ownerId', 'rowId').wherePivot('allowed', true).withPivot('kind'),
      morphLinked: morphToMany(() => Row, 'subject', links, 'rowId', 'id', 'id', 'kind', 'ownerId').wherePivot('allowed', true),
      inverseLinked: morphedByMany(() => Row, 'subject', links, 'ownerId', 'id', 'id', 'kind', 'rowId').wherePivot('allowed', true),
    },
  })
  const owner = await Owner.findOrFail(1)
  return { db, table, rows, Row, owner }
}

const relationCases = [
  { name: 'many', selective: [1, 2, 5], all: [1, 2, 5, 6] },
  { name: 'one', selective: [1, 2, 5], all: [1, 2, 5, 6] },
  { name: 'morphs', selective: [1, 2], all: [1, 2, 6] },
  { name: 'morph', selective: [1, 2], all: [1, 2, 6] },
  { name: 'belongs', selective: [1], all: [1] },
  { name: 'latest', selective: [7], all: [7] },
  { name: 'latestMorph', selective: [7], all: [7] },
  { name: 'through', selective: [1, 2, 5], all: [1, 2, 5, 6] },
  { name: 'oneThrough', selective: [1, 2, 5], all: [1, 2, 5, 6] },
  { name: 'linked', selective: [1, 2, 5], all: [1, 2, 5, 6] },
  { name: 'morphLinked', selective: [1, 2], all: [1, 2, 6] },
  { name: 'inverseLinked', selective: [1, 2], all: [1, 2, 6] },
] as const

it.each(relationCases)('keeps fixed-owner constraints and user predicates when removing scopes on $name', async ({ name, selective, all }) => {
  const { db, Row, owner } = await scopeFixture()
  await openDatabase('sqlite', { connectionName: 'unrelated-default' })
  const original = (await holoRuntimeInternals.relationQuery(owner, name)).where('tenant', 'one').orderBy('id')
  const removed = original.withoutGlobalScope('active')
  expect(removed.getConnection()).toBe(db)
  expect(removed.getConnectionName()).toBe('owner-scopes')
  expect(await removed.pluck('id')).toEqual(selective)
  expect(await original.pluck('id')).toEqual([1])
  expect(await original.withoutGlobalScopes(['active']).pluck('id')).toEqual(selective)
  expect(await original.withoutGlobalScopes().pluck('id')).toEqual(all)
  expect(await original.withoutGlobalScopes([]).pluck('id')).toEqual(all)
  expect(await removed.withoutGlobalScope('visible').pluck('id')).toEqual(all)
  expect(await removed.withoutGlobalScope('missing').pluck('id')).toEqual(selective)
  expect(await removed.offset(1).limit(1).pluck('id')).toEqual(selective.slice(1, 2))
  expect(await original.offset(1).limit(1).withoutGlobalScope('active').pluck('id')).toEqual(selective.slice(1, 2))
  const orQuery = (await holoRuntimeInternals.relationQuery(owner, name))
    .where('tenant', 'one').where(query => query.where('id', 1).orWhere('id', 3)).withoutGlobalScopes()
  expect(await orQuery.pluck('id')).toEqual(name === 'latest' || name === 'latestMorph' ? [] : [1])
  expect(() => removed.union(removed)).toThrow(/owner constraint/)
  expect(() => removed.unionAll(removed)).toThrow(/owner constraint/)
  expect(() => removed.from('relation_scope_rows')).toThrow(/owner constraint/)
  await expect(removed.truncate()).rejects.toThrow(/relationship owner/)
  const write = original.reorder('id', 'desc').limit(1).withoutGlobalScope('active')
  expect((await write.update({ active: true })).affectedRows).toBe(1)
  expect(await db.table(Row.definition.table).where('active', true).orderBy('id').pluck('id')).toEqual([...new Set([1, selective.at(-1)])].sort())
  expect((await removed.where('id', 'in', [2, 3, 4]).delete()).affectedRows).toBe(selective.some(id => id === 2) ? 1 : 0)
  expect(await db.table(Row.definition.table).where('id', 'in', [3, 4]).orderBy('id').pluck('id')).toEqual([3, 4])
})

it('removes scope-owned eager loads, aggregates, existence filters and casts while retaining caller customizations', async () => {
  const { db, table, rows } = await scopeFixture()
  const notes = defineGeneratedTable('relation_scope_notes', { id: column.integer().primaryKey(), rowId: column.integer() })
  await db.executeCompiled({ sql: 'CREATE TABLE relation_scope_notes (id INTEGER PRIMARY KEY, rowId INTEGER)', source: 'schema' })
  await db.table(notes).insert([{ id: 1, rowId: 1 }, { id: 2, rowId: 2 }])
  const Note = defineModel(notes)
  const Row = defineModel(rows, {
    name: 'GraphRow',
    globalScopes: {
      active: query => query.where('active', true),
      graph: query => query.with('notes').withCount('notes').whereHas('notes').withCasts({ kind: { get: value => `scope:${String(value)}` } }),
    },
    relations: { notes: hasMany(() => Note, 'rowId') },
  })
  const Owner = defineModel(table, { name: 'CustomScopeOwner', relations: { rows: hasMany(() => Row, 'ownerId') } })
  const original = await holoRuntimeInternals.relationQuery(await Owner.findOrFail(1), 'rows')
  const scoped = await original.withoutGlobalScope('active').orderBy('id').getJson()
  expect(scoped.map(row => row.id)).toEqual([1, 2])
  expect(scoped[0]).toMatchObject({ kind: 'scope:owner', notes_count: 1, notes: [{ id: 1 }] })
  const removed = await original.withoutGlobalScope('graph').firstOrFail()
  expect(removed.toJSON()).toMatchObject({ id: 1, kind: 'owner' })
  expect(removed.toJSON()).not.toHaveProperty('notes')
  expect(removed.toJSON()).not.toHaveProperty('notes_count')
  const customized = original.with('notes').withExists('notes').withCasts({ kind: { get: value => `caller:${String(value)}` } })
  const rebuilt = customized.withoutGlobalScopes()
  const entity = await rebuilt.where('id', 1).firstOrFail()
  expect(entity.toJSON()).toMatchObject({ id: 1, kind: 'caller:owner', notes_exists: true, notes: [{ id: 1 }] })
  expect(entity.toJSON()).not.toHaveProperty('notes_count')
  expectTypeOf(entity.id).toEqualTypeOf<number>()
  expectTypeOf(entity.notes).toBeFunction()
  expectTypeOf(entity).not.toHaveProperty('notes_exists')
  const reloaded = await rebuilt.with('notes').withExists('notes').firstOrFail()
  expectTypeOf(reloaded.notes[0]!.id).toEqualTypeOf<number>()
  expectTypeOf(reloaded.toAttributes().notes_exists).toEqualTypeOf<boolean | undefined>()
  expect(await rebuilt.where('tenant', 'one').orderBy('id').pluck('id')).toEqual([1, 2, 5, 6, 7])
})

it('rebinds owner predicates when removing a scope that aliases the related source', async () => {
  const { table, rows } = await scopeFixture()
  const Row = defineModel(rows, { name: 'AliasedRow', globalScopes: { aliased: query => query.from(`${rows.tableName} as scoped`) } })
  const Owner = defineModel(table, { name: 'AliasedScopeOwner', relations: { rows: hasMany(() => Row, 'ownerId') } })
  const query = (await holoRuntimeInternals.relationQuery(await Owner.findOrFail(1), 'rows')).where('tenant', 'one').whereKey([1, 2, 5, 6, 7])
  expect(await query.withoutGlobalScope('aliased').orderBy('id').pluck('id')).toEqual([1, 2, 5, 6, 7])
})
