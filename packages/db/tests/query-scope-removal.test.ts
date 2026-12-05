import { beforeEach, expect, expectTypeOf, it } from 'vitest'
import { column, defineGeneratedTable, defineModel, hasMany, holoRuntimeInternals, resetDB } from '../src'
import { openDatabase } from './support/database'

beforeEach(() => resetDB())

async function fixture(namedScope: boolean) {
  const { db, schema, table } = await openDatabase('sqlite', { connectionName: 'scoped-removal' })
  const rows = defineGeneratedTable('scope_removal_rows', {
    id: column.string().primaryKey(), ownerId: column.integer(), tenantId: column.string(),
    active: column.boolean(), deleted_at: column.timestamp().nullable(),
  })
  await schema.createTable(rows.tableName, table => {
    table.string('id').primaryKey()
    table.integer('ownerId')
    table.string('tenantId')
    table.boolean('active')
    table.timestamp('deleted_at').nullable()
  })
  await db.table(table).insert({ id: 1, name: 'owner' })
  await db.table(rows).insert([
    { id: 'active', ownerId: 1, tenantId: 'one', active: true, deleted_at: null },
    { id: 'inactive', ownerId: 1, tenantId: 'one', active: false, deleted_at: null },
    { id: 'deleted', ownerId: 1, tenantId: 'one', active: false, deleted_at: new Date('2026-01-01') },
    { id: 'foreign', ownerId: 2, tenantId: 'one', active: true, deleted_at: null },
    { id: 'tenant', ownerId: 1, tenantId: 'two', active: true, deleted_at: null },
  ])
  const Note = defineModel(table, { name: 'RemovalNote' })
  const Row = defineModel(rows, {
    name: 'RemovalRow', softDeletes: true, timestamps: false, fillable: ['active'],
    globalScopes: namedScope ? { active: query => query.where('active', true) } : {},
    relations: { notes: hasMany(() => Note, 'id', 'ownerId') },
  })
  const Owner = defineModel(table, { name: 'RemovalOwner', relations: { rows: hasMany(() => Row, 'ownerId') } })
  const owner = await Owner.findOrFail(1)
  return { db, rows, Row, owner }
}

const queryKinds = ['plain', 'owner', 'removed', 'ownerRemoved'] as const
const removals = ['all', 'empty', 'missing', 'missingList', 'repeated'] as const

it.each(queryKinds.flatMap(kind => removals.map(removal => ({ kind, removal }))))('preserves caller isolation for $removal scope removal on a $kind query', async ({ kind, removal }) => {
  const named = kind === 'removed' || kind === 'ownerRemoved'
  const { db, rows, Row, owner } = await fixture(named)
  const base = kind === 'owner' || kind === 'ownerRemoved' ? await holoRuntimeInternals.relationQuery(owner, 'rows') : Row.query()
  const unscoped = named ? base.withoutGlobalScope('active') : base
  const restricted = unscoped.withTrashed().where('ownerId', 1).where('tenantId', 'one').orderBy('id')
  const query = removal === 'all' ? restricted.withoutGlobalScopes()
    : removal === 'empty' ? restricted.withoutGlobalScopes([])
      : removal === 'missing' ? restricted.withoutGlobalScope('missing')
        : removal === 'missingList' ? restricted.withoutGlobalScopes(['missing'])
          : restricted.withoutGlobalScope('active').withoutGlobalScopes(['active'])
  expect(query.getConnection()).toBe(db)
  expect(await query.pluck('id')).toEqual(['active', 'deleted', 'inactive'])
  expect(await query.where(inner => inner.where('id', 'active').orWhere('id', 'foreign')).pluck('id')).toEqual(['active'])
  expect(await query.offset(1).limit(1).pluck('id')).toEqual(['deleted'])
  const ids = query.select('id').getTableQueryBuilder()
  expect(await db.table(rows).whereInSub('id', ids).orderBy('id').pluck('id')).toEqual(['active', 'deleted', 'inactive'])
  expect((await query.where('id', 'in', ['active', 'foreign', 'tenant']).update({ active: false })).affectedRows).toBe(1)
  expect(await db.table(rows).where('id', 'foreign').value('active')).toBe(true)
  expect(await db.table(rows).where('id', 'tenant').value('active')).toBe(true)
})

it('treats a missing named scope as a no-op when other named scopes remain', async () => {
  const { Row } = await fixture(true)
  const query = Row.query().where('ownerId', 1).where('tenantId', 'one').orderBy('id')
  expect(await query.withoutGlobalScope('missing').pluck('id')).toEqual(['active'])
  expect(await query.withoutGlobalScopes(['missing']).pluck('id')).toEqual(['active'])
})

it('retains caller eager loads, aggregate loads, casts, selections and bounds during no-op removal', async () => {
  const { Row } = await fixture(false)
  const customized = Row.query().where('ownerId', 1).where('tenantId', 'one')
    .with('notes').withCount('notes').withCasts({ tenantId: { get: value => `cast:${String(value)}` } })
    .select('id', 'ownerId', 'tenantId').orderBy('id', 'desc').limit(1).offset(0)
  const removed = customized.withoutGlobalScope('missing')
  const entity = await removed.firstOrFail()
  expect(entity.toJSON()).toMatchObject({ id: 'inactive', tenantId: 'cast:one', notes_count: 1, notes: [{ id: 1 }] })
  expect(entity.toJSON()).not.toHaveProperty('active')
  expectTypeOf(entity.id).toEqualTypeOf<string>()
  expectTypeOf(entity.notes).toBeFunction()
  expectTypeOf(entity.toAttributes()).not.toHaveProperty('notes_count')
  const reloaded = await removed.with('notes').withCount('notes').firstOrFail()
  expectTypeOf(reloaded.notes[0]!.id).toEqualTypeOf<number>()
  expectTypeOf(reloaded.toAttributes().notes_count).toEqualTypeOf<number | undefined>()
})

it.each(['single', 'mixedList', 'all'] as const)('retains caller predicates when an ordinary %s removal excludes an applied scope', async removal => {
  const { Row } = await fixture(true)
  const restricted = Row.query().withTrashed().where('ownerId', 1).where('tenantId', 'one').orderBy('id')
  const query = removal === 'single' ? restricted.withoutGlobalScope('active')
    : removal === 'mixedList' ? restricted.withoutGlobalScopes(['missing', 'active']) : restricted.withoutGlobalScopes()
  expect(await query.pluck('id')).toEqual(['active', 'deleted', 'inactive'])
  expect(await query.withoutGlobalScope('active').withoutGlobalScope('missing').pluck('id')).toEqual(['active', 'deleted', 'inactive'])
})

it('preserves soft-delete modes for missing names and the existing ordinary all-scope removal mode', async () => {
  const { Row } = await fixture(false)
  const restricted = Row.query().where('ownerId', 1).where('tenantId', 'one').orderBy('id')
  expect(await restricted.withoutGlobalScope('missing').pluck('id')).toEqual(['active', 'inactive'])
  expect(await restricted.onlyTrashed().withoutGlobalScopes(['missing']).pluck('id')).toEqual(['deleted'])
  expect(await restricted.withoutGlobalScopes().pluck('id')).toEqual(['active', 'deleted', 'inactive'])
})

it.each([
  { excluded: 'active', expected: ['foreign', 'inactive', 'tenant'] },
  { excluded: ['active', 'foreign'], expected: ['inactive', 'tenant'] },
])('preserves excluded keys after removing an aliasing scope: $excluded', async ({ excluded, expected }) => {
  const { rows } = await fixture(false)
  const Row = defineModel(rows, {
    softDeletes: true,
    globalScopes: { aliased: query => query.from(`${rows.tableName} as scoped`) },
  })
  const query = Row.query().whereKeyNot(excluded).withoutGlobalScope('aliased').orderBy('id')
  expect(await query.pluck('id')).toEqual(expected)
})

it.each([
  { group: 'where', expected: ['foreign', 'inactive', 'tenant'] },
  { group: 'orWhere', expected: ['foreign', 'inactive', 'tenant'] },
  { group: 'whereNot', expected: ['active'] },
  { group: 'orWhereNot', expected: ['active'] },
] as const)('preserves grouped excluded keys after removing an aliasing scope: $group', async ({ group, expected }) => {
  const { rows } = await fixture(false)
  const Row = defineModel(rows, {
    softDeletes: true,
    globalScopes: { aliased: query => query.from(`${rows.tableName} as scoped`) },
  })
  const query = Row.query()[group](query => query.whereKeyNot('active')).withoutGlobalScope('aliased').orderBy('id')
  expect(await query.pluck('id')).toEqual([...expected])
})

it('retains excluded keys when the caller changes the original array before scope removal', async () => {
  const { Row } = await fixture(true)
  const excluded = ['active']
  const query = Row.query().whereKeyNot(excluded).orderBy('id')
  excluded.push('foreign')
  expect(await query.withoutGlobalScope('active').pluck('id')).toEqual(['foreign', 'inactive', 'tenant'])
})

it('rebinds grouped excluded keys to an unaliased schema-qualified table', async () => {
  const { rows } = await fixture(false)
  const qualified = defineGeneratedTable(`main.${rows.tableName}`, {
    id: column.string().primaryKey(), deleted_at: column.timestamp().nullable(),
  })
  const Row = defineModel(qualified, {
    softDeletes: true,
    globalScopes: { aliased: query => query.from(`${qualified.tableName} as scoped`) },
  })
  const query = Row.query().where(query => query.whereKeyNot('active')).withoutGlobalScope('aliased').orderBy('id')
  expect(await query.pluck('id')).toEqual(['foreign', 'inactive', 'tenant'])
})

it('retains grouped JSON filters when the caller changes the original object before scope removal', async () => {
  const { db, table } = await openDatabase('sqlite')
  await db.table(table).insert([
    { id: 1, name: 'Ada', active: true, settings: { profile: { name: 'Ada' } } },
    { id: 2, name: 'Grace', active: true, settings: { profile: { name: 'Grace' } } },
  ])
  const Row = defineModel(table, {
    timestamps: false,
    globalScopes: { active: query => query.where('active', true) },
  })
  const filter = { profile: { name: 'Ada' } }
  const query = Row.query().where(query => query.whereJsonContains('settings', filter))
  filter.profile.name = 'Grace'
  expect(await query.withoutGlobalScope('active').pluck('id')).toEqual([1])
})

it('rebinds explicit source aliases during scope removal while preserving joined aliases', async () => {
  const { rows } = await fixture(false)
  const Row = defineModel(rows, {
    softDeletes: true,
    globalScopes: { aliased: query => query.from(`${rows.tableName} as scoped`) },
  })
  const query = Row.query().join(`${rows.tableName} as peer`, 'scoped.id', '=', 'peer.id')
    .where('scoped.tenantId', 'one').where('peer.ownerId', 1)
    .select('scoped.id').orderBy('scoped.id')
  expect(await query.withoutGlobalScope('aliased').pluck('id')).toEqual(['active', 'inactive'])
})

it('retains captured relationship filters when removing a parent scope', async () => {
  const { db, schema, table } = await openDatabase('sqlite')
  const profiles = defineGeneratedTable('captured_scope_profiles', {
    id: column.integer().primaryKey(), ownerId: column.integer(), settings: column.json(),
  })
  await schema.createTable(profiles.tableName, table => {
    table.integer('id').primaryKey()
    table.integer('ownerId')
    table.json('settings')
  })
  await db.table(table).insert([{ id: 1, name: 'Ada', active: true }, { id: 2, name: 'Grace', active: true }])
  await db.table(profiles).insert([
    { id: 1, ownerId: 1, settings: { name: 'Ada' } },
    { id: 2, ownerId: 2, settings: { name: 'Grace' } },
  ])
  const Profile = defineModel(profiles, { timestamps: false })
  const Owner = defineModel(table, {
    timestamps: false,
    globalScopes: {
      active: query => query.where('active', true),
      aliased: query => query.from(`${table.tableName} as scoped`),
    },
    relations: { profiles: hasMany(() => Profile, 'ownerId') },
  })
  const filter = { name: 'Ada' }
  let calls = 0
  const query = Owner.whereHas('profiles', query => {
    calls += 1
    return query.whereJsonContains('settings', filter)
  })
  expect(await query.pluck('id')).toEqual([1])
  filter.name = 'Grace'
  expect(await query.withoutGlobalScope('active').pluck('id')).toEqual([1])
  expect(await query.withoutGlobalScopes().withoutGlobalScope('active').pluck('id')).toEqual([1])
  expect(calls).toBe(1)
})
