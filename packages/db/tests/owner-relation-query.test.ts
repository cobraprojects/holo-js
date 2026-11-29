import { randomUUID } from 'node:crypto'
import { expect, expectTypeOf, it, onTestFinished } from 'vitest'
import { belongsTo, belongsToMany, column, configureDB, createConnectionManager, defineGeneratedTable, defineModel, hasMany, hasManyThrough, hasOne, holoRuntimeInternals, latestMorphOne, latestOfMany, morphMany, morphOne, morphTo } from '../src'
import { integrationDrivers, openDatabase } from './support/database'

it.each(integrationDrivers(['sqlite', 'postgres', 'mysql']))('scopes pivot reads, cursor pages and writes to the owner on %s', async driver => {
  const { db, schema, table } = await openDatabase(driver, { connectionName: 'owner' })
  const links = defineGeneratedTable(`owner_links_${randomUUID().replaceAll('-', '')}`, {
    id: column.integer().unique(),
    owner_name: column.string(),
    member_name: column.string(),
    rank: column.integer(),
  })
  await schema.createTable(links.tableName, blueprint => {
    blueprint.integer('id').unique()
    blueprint.string('owner_name')
    blueprint.string('member_name')
    blueprint.integer('rank')
  })
  onTestFinished(() => schema.dropTable(links.tableName))
  await db.table(table).insert([
    { id: 5, name: 'unrelated', active: true },
    { id: 1, name: 'owner', active: false }, { id: 2, name: 'first', active: true }, { id: 3, name: 'second', active: true }, { id: 4, name: 'hidden', active: false },
  ])
  await db.table(links).insert([
    { owner_name: 'owner', member_name: 'first', rank: 2 },
    { owner_name: 'owner', member_name: 'first', rank: 3 },
    { owner_name: 'owner', member_name: 'second', rank: 1 },
    { owner_name: 'owner', member_name: 'second', rank: 0 },
    { owner_name: 'owner', member_name: 'hidden', rank: 4 },
    { owner_name: 'other', member_name: 'second', rank: 5 },
  ].map((link, index) => ({ ...link, id: index + 1 })))
  const Member = defineModel(table, { fillable: ['active'], globalScopes: { active: query => query.where('active', true) } })
  const Owner = defineModel(table, { connectionName: 'owner', relations: {
    members: belongsToMany(() => Member, links, 'owner_name', 'member_name', 'name', 'name')
      .withPivot('rank').wherePivot('rank', '>', 0).orderByPivot('rank', 'desc').as('membership'),
    subject: morphTo('subject'),
  } })
  const owner = await Owner.findOrFail(1)
  await openDatabase('sqlite', { connectionName: 'other' })
  const members = await holoRuntimeInternals.relationQuery(owner, 'members')
  expect(members.getConnection()).toBe(db)
  const sorted = await members.select('name').get()
  expectTypeOf(sorted[0]!.membership.rank).toEqualTypeOf<number>()
  expect(sorted.map(row => [row.name, row.membership.rank])).toEqual([['first', 3], ['first', 2], ['second', 1]])
  const filtered = members.applyGlobalScope(query => query.where('name', 'second')).where(query => query.where('id', 3).orWhere('id', 4))
  expect(await filtered.reorder('id').count()).toBe(1)
  const byMember = members.reorder('id')
  const first = await byMember.cursorPaginate(1)
  const second = await byMember.cursorPaginate(1, first.nextCursor)
  const third = await byMember.cursorPaginate(1, second.nextCursor)
  expect([first, second, third].map(page => page.data[0]?.membership.rank)).toEqual([2, 3, 1])
  expect(third.nextCursor).toBeNull()
  expect((await members.where('name', 'in', ['first', 'unrelated']).update({ active: false })).affectedRows).toBe(1)
  expect(await members.delete()).toMatchObject({ affectedRows: 1 })
  expect(await db.table(table).orderBy('id').pluck('id')).toEqual([1, 2, 4, 5])
  await expect(members.truncate()).rejects.toThrow(/scoped to a relationship owner/)
  // @ts-expect-error a morphTo has no fixed related model
  await expect(holoRuntimeInternals.relationQuery(owner, 'subject')).rejects.toThrow(/fixed target/)
})

it.each(['typed', 'untyped'])('applies stored key types to a named pivot with a %s target', async (kind) => {
  const { db, schema, table } = await openDatabase('sqlite', { connectionName: 'secondary' })
  onTestFinished(holoRuntimeInternals.useGeneratedSchemaConnection('default'))
  await schema.createTable('named_links', blueprint => {
    blueprint.string('owner_key')
    blueprint.string('member_key')
  })
  await db.table(table).insert([{ id: 1, name: 'owner' }, { id: 2, name: 'member' }])
  await db.table('named_links').insert([
    { owner_key: '1', member_key: '2' },
    { owner_key: '01', member_key: '2' },
    { owner_key: '1', member_key: '02' },
  ])
  const Member = kind === 'typed' ? defineModel(table) : defineModel(table.tableName, { connectionName: 'secondary' })
  const Owner = defineModel(table, { connectionName: 'secondary', relations: { members: belongsToMany(() => Member, 'named_links', 'owner_key', 'member_key') } })
  const owner = await Owner.findOrFail(1)
  const query = await holoRuntimeInternals.relationQuery(owner, 'members')
  const loaded = await owner.load('members')
  expect(await query.getJson()).toEqual(loaded.members.map(row => row.toJSON()))
  expect(await query.count()).toBe(1)
  await expect(query.cursorPaginate()).rejects.toThrow(/unique, non-null key on the linking table/)
})

it('runs fixed-target reads on the database containing the related rows', async () => {
  const owners = await openDatabase('sqlite', { connectionName: 'owner' })
  const children = await openDatabase('sqlite', { connectionName: 'child' })
  configureDB(createConnectionManager({ defaultConnection: 'owner', connections: { owner: owners.db, child: children.db } }))
  onTestFinished(holoRuntimeInternals.useGeneratedSchemaConnection('owner'))
  const records = defineGeneratedTable('child_records', {
    id: column.integer().primaryKey(), ownerId: column.integer(), type: column.string(),
  })
  await children.schema.createTable(records.tableName, table => {
    table.integer('id').primaryKey()
    table.integer('ownerId')
    table.string('type')
  })
  await owners.db.table(owners.table).insert({ id: 1, name: 'owner' })
  await children.db.table(records).insert([
    { id: 10, ownerId: 1, type: 'owner' }, { id: 11, ownerId: 1, type: 'owner' },
    { id: 12, ownerId: 1, type: 'other' }, { id: 13, ownerId: 2, type: 'owner' },
  ])
  const Parent = defineModel(owners.table, { connectionName: 'owner' })
  const Child = defineModel(records, { connectionName: 'child', relations: { parent: belongsTo(() => Parent, 'ownerId') } })
  const UntypedChild = defineModel(records.tableName, { name: 'UntypedChild', connectionName: 'child' })
  const Owner = defineModel(owners.table, { name: 'CrossConnectionOwner', connectionName: 'owner', morphClass: 'owner', relations: {
    children: hasMany(() => Child, 'ownerId'),
    child: hasOne(() => UntypedChild, 'ownerId'),
    latest: latestOfMany(() => Child, 'ownerId'),
    notes: morphMany(() => Child, 'subject', 'type', 'ownerId'),
    note: morphOne(() => Child, 'subject', 'type', 'ownerId'),
    latestNote: latestMorphOne(() => Child, 'subject', 'id', 'type', 'ownerId'),
    viaChild: hasManyThrough(() => Child, () => Child, 'ownerId', 'id'),
    viaParent: hasManyThrough(() => Child, () => Parent, 'id', 'ownerId'),
    linked: belongsToMany(() => Child, 'owner_links', 'ownerId', 'childId'),
  } })
  await owners.schema.createTable('owner_links', table => { table.integer('ownerId'); table.integer('childId') })
  await owners.db.table('owner_links').insert({ ownerId: 1, childId: 10 })
  const owner = await Owner.findOrFail(1)
  const { relationQuery } = holoRuntimeInternals
  const direct = await relationQuery(owner, 'children')
  expect(direct.getConnection()).toBe(children.db)
  expect(await direct.orderBy('id').pluck('id')).toEqual((await owner.load('children')).children.map(row => row.id).sort())
  const page = await direct.orderBy('id', 'desc').paginate(1)
  expect([page.data[0]?.id, page.meta.total]).toEqual([12, 3])
  expect(await (await relationQuery(owner, 'child')).count()).toBe(3)
  expect(await (await relationQuery(owner, 'latest')).pluck('id')).toEqual([12])
  expect(await (await relationQuery(owner, 'notes')).orderBy('id').pluck('id')).toEqual([10, 11])
  expect(await (await relationQuery(owner, 'note')).count()).toBe(2)
  expect(await (await relationQuery(owner, 'latestNote')).pluck('id')).toEqual([11])
  const child = await Child.findOrFail(10)
  expect(await (await relationQuery(child, 'parent')).pluck('name')).toEqual([(await child.load('parent')).parent?.name])
  expect(await (await relationQuery(owner, 'viaChild')).orderBy('id').pluck('id')).toEqual([10, 11, 12])
  expect(await (await relationQuery(owner, 'viaChild')).where('id', '>=', 12).delete()).toMatchObject({ affectedRows: 1 })
  expect(await children.db.table(records).where('id', 13).exists()).toBe(true)
  expect((await owner.load('linked')).linked.map(row => row.id)).toEqual([10])
  expect((await owner.load('viaParent')).viaParent.map(row => row.id).sort()).toEqual([10, 11])
  await expect(relationQuery(owner, 'linked')).rejects.toThrow(/pivot join across database connections/)
  await expect(relationQuery(owner, 'viaParent')).rejects.toThrow(/join across database connections/)
})

it.each(integrationDrivers(['sqlite', 'mysql']).flatMap(driver => (['string', 'ulid'] as const).map(kind => ({ driver, kind }))))('uses stored $kind key equality on case-insensitive relationship columns on $driver', async ({ driver, kind }) => {
  const { db, schema, table } = await openDatabase(driver)
  const children = defineGeneratedTable(`case_children_${randomUUID().replaceAll('-', '')}`, {
    id: column.integer().primaryKey(), parent: column[kind](),
  })
  const parentType = driver === 'sqlite' ? 'TEXT COLLATE NOCASE' : 'VARCHAR(255) CHARACTER SET latin1 COLLATE latin1_swedish_ci'
  await db.executeCompiled({ sql: `CREATE TABLE ${children.tableName} (id INTEGER PRIMARY KEY, parent ${parentType})`, source: 'schema' })
  onTestFinished(() => schema.dropTable(children.tableName))
  const key = kind === 'string' ? 'Café' : '01ARZ3NDEKTSV4RRFFQ69G5FAV'
  await db.table(table).insert({ id: 1, name: key })
  await db.table(children).insert([{ id: 1, parent: key.toLowerCase() }, { id: 2, parent: key }])
  const Child = defineModel(children)
  const Link = defineModel(table, { name: 'OwnerKeyLink' + children.tableName })
  const Parent = defineModel(table, { relations: {
    children: hasMany(() => Child, 'parent', 'name'),
    linked: hasManyThrough(() => Child, () => Link, 'id', 'parent', 'id', 'name'),
  } })
  const owner = await Parent.findOrFail(1)
  const query = await holoRuntimeInternals.relationQuery(owner, 'children')
  const loaded = (await owner.load('children')).children.map(row => row.id)
  expect(loaded).toEqual([2])
  expect(await query.pluck('id')).toEqual(loaded)
  expect(await (await holoRuntimeInternals.relationQuery(owner, 'linked')).pluck('id')).toEqual(loaded)
  expect((await query.paginate(1)).meta.total).toBe(1)
})

it.each(integrationDrivers(['sqlite', 'postgres', 'mysql']))('preserves the selected owner rows for grouped, ordered and one-of-many writes on %s', async driver => {
  const { db, table } = await openDatabase(driver)
  await db.table(table).insert([{ id: 1, name: 'a' }, { id: 2, name: 'a' }, { id: 3, name: 'b' }])
  const Member = defineModel(table, { fillable: ['active'] })
  const Owner = defineModel(table, { relations: {
    members: hasMany(() => Member, 'name', 'name'),
    latest: latestOfMany(() => Member, 'name', 'name'),
    linked: hasManyThrough(() => Member, () => Member, 'name', 'name', 'name', 'name'),
  } })
  const owner = await Owner.with('members').firstOrFail()
  // @ts-expect-error eager loading preserves the owner's declared relationship names
  await expect(holoRuntimeInternals.relationQuery(owner, 'missing')).rejects.toThrow(/not defined/)
  const members = (await holoRuntimeInternals.relationQuery(owner, 'members')).getTableQueryBuilder()
  const both = members.where('id', 1).orWhere('id', 2).orderBy('id')
  const firstMember = await both.cursorPaginate(1)
  const secondMember = await both.cursorPaginate(1, firstMember.nextCursor)
  expect([firstMember.data[0]?.id, secondMember.data[0]?.id, secondMember.nextCursor]).toEqual([1, 2, null])
  const filtered = members.where('id', 1).orWhere('id', 3)
  expect(await filtered.pluck('id')).toEqual([1])
  expect((await filtered.update({ active: true })).affectedRows).toBe(1)
  expect((await members.distinct().orderBy('name').orderBy('id').limit(1).update({ active: false })).affectedRows).toBe(1)
  expect(await db.table(table).where('active', true).count()).toBe(0)
  expect((await members.groupBy('id').having('id', '>', 10).delete()).affectedRows).toBe(0)
  const linked = await holoRuntimeInternals.relationQuery(owner, 'linked')
  const first = await linked.cursorPaginate(1)
  const second = await linked.cursorPaginate(1, first.nextCursor)
  expect([first.data[0]?.id, second.data[0]?.id]).toEqual([1, 1])
  expect(second.nextCursor).toBeTruthy()
  const ordered = members.select('id as rank').orderBy('rank', 'desc').limit(1)
  expect((await ordered.update({ active: true })).affectedRows).toBe(1)
  expect(await db.table(table).where('active', true).orderBy('id').pluck('id')).toEqual([2])
  const latest = await holoRuntimeInternals.relationQuery(owner, 'latest')
  expect((await latest.delete()).affectedRows).toBe(1)
  expect(await db.table(table).orderBy('id').pluck('id')).toEqual([1, 3])
})
