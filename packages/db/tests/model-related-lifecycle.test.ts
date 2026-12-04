import { createSQLiteAdapter } from '@holo-js/db-sqlite'
import { beforeEach, expect, it, onTestFinished } from 'vitest'
import { ModelNotFoundException, belongsTo, column, configureDB, createConnectionManager, createDatabase, createDialect, defineGeneratedTable, defineModel, hasOne, morphOne, resetDB } from '../src'
import { createTestTable } from './support/schema'

beforeEach(() => resetDB())

const relationKinds = ['hasOne', 'belongsTo', 'morphOne'] as const

async function setup(kind: typeof relationKinds[number]) {
  const adapter = createSQLiteAdapter({ filename: ':memory:' })
  onTestFinished(() => adapter.disconnect())
  const db = createDatabase({ adapter, dialect: createDialect('sqlite') })
  configureDB(createConnectionManager({ defaultConnection: 'default', connections: { default: db } }))
  const owners = defineGeneratedTable('owners', { id: column.string().primaryKey(), profileId: column.string().nullable() })
  const profiles = defineGeneratedTable('profiles', {
    id: column.string().primaryKey(), name: column.string(), ownerId: column.string().nullable(), ownerType: column.string().nullable(), tenantId: column.integer().nullable(),
  })
  await createTestTable(db, owners)
  await createTestTable(db, profiles)
  const lifecycle: string[] = []
  let failAfterSave = false
  const Profile = defineModel(profiles, {
    timestamps: false, fillable: ['id', 'name'], observers: [{ creating() { lifecycle.push('declared') } }],
  })
  const SpecializedProfile = defineModel(profiles, {
    timestamps: false,
    fillable: ['id', 'name'],
    mutators: { name: value => String(value).trim() },
    casts: { name: { get: value => String(value).replace(/^stored:/, ''), set: value => `stored:${String(value)}` } },
    observers: [{
      creating() { lifecycle.push('specialized:creating') },
      updating() { lifecycle.push('specialized:updating') },
      saved() {
        lifecycle.push('specialized:saved')
        if (failAfterSave) throw new Error('Specialized save failed')
      },
    }],
  })
  const Owner = defineModel(owners, {
    timestamps: false,
    fillable: ['id'],
    relations: { profile: kind === 'belongsTo' ? belongsTo(() => Profile, 'profileId') : kind === 'morphOne' ? morphOne(() => Profile, 'owner', 'ownerType', 'ownerId') : hasOne(() => Profile, 'ownerId') },
  })
  const owner = await Owner.create({ id: 'owner' })
  return { db, owners, profiles, Profile, SpecializedProfile, Owner, owner, lifecycle, failOnSave: () => { failAfterSave = true } }
}

it.each(relationKinds)('preserves the supplied compatible model lifecycle for %s', async kind => {
  const { db, profiles, SpecializedProfile, owner, lifecycle } = await setup(kind)
  const profile = SpecializedProfile.make({ id: 'profile', name: ' Ada ' })
  const saved = await owner.saveRelated('profile', profile)
  expect(saved).toBe(profile)
  expect(await db.table(profiles).where('id', 'profile').value('name')).toBe('stored:Ada')
  expect(saved.get('name')).toBe('Ada')
  expect(lifecycle).toEqual(['specialized:creating', 'specialized:saved'])
  if (kind === 'belongsTo') {
    expect(owner.get('profileId')).toBe('profile')
  } else {
    expect(saved.get('ownerId')).toBe('owner')
    expect(owner.getRelation('profile')).toBe(saved)
    if (kind === 'morphOne') expect(saved.get('ownerType')).toBe('Owner')
  }
  profile.set('name', ' Grace ')
  await owner.saveRelated('profile', profile)
  expect(await db.table(profiles).where('id', 'profile').value('name')).toBe('stored:Grace')
  expect(profile.get('name')).toBe('Grace')
  expect(lifecycle).toEqual(['specialized:creating', 'specialized:saved', 'specialized:updating', 'specialized:saved'])
  lifecycle.length = 0
  await owner.saveRelatedQuietly('profile', SpecializedProfile.make({ id: 'quiet', name: ' Quiet ' }))
  expect(lifecycle).toEqual([])
  expect(await db.table(profiles).where('id', 'quiet').value('name')).toBe('stored:Quiet')
})

it.each(relationKinds)('rolls back a failed specialized %s lifecycle', async kind => {
  const { db, owners, profiles, SpecializedProfile, owner, lifecycle, failOnSave } = await setup(kind)
  const profile = SpecializedProfile.make({ id: 'profile', name: 'Ada' })
  failOnSave()
  await expect(owner.saveRelated('profile', profile)).rejects.toThrow('Specialized save failed')
  expect(await db.table(profiles).count()).toBe(0)
  expect(await db.table(owners).where('id', 'owner').value('profileId')).toBeNull()
  expect(profile.exists()).toBe(false)
  expect(lifecycle).toEqual(['specialized:creating', 'specialized:saved'])
})

it.each(relationKinds)('keeps a specialized %s save inside the caller transaction', async kind => {
  const { db, owners, profiles, SpecializedProfile, owner } = await setup(kind)
  const profile = SpecializedProfile.make({ id: 'profile', name: 'Ada' })
  await expect(db.transaction(async tx => {
    await owner.saveRelated('profile', profile)
    expect(await tx.table(profiles).where('id', 'profile').value('name')).toBe('stored:Ada')
    if (kind === 'belongsTo') expect(await tx.table(owners).where('id', 'owner').value('profileId')).toBe('profile')
    throw new Error('Roll back relationship')
  })).rejects.toThrow('Roll back relationship')
  expect(await db.table(profiles).count()).toBe(0)
  expect(await db.table(owners).where('id', 'owner').value('profileId')).toBeNull()
})

it.each(['table', 'name', 'connection', 'context'] as const)('rejects a related model with an incompatible %s before persistence', async mismatch => {
  const { db, profiles, Profile, owner } = await setup('hasOne')
  const adapter = createSQLiteAdapter({ filename: ':memory:' })
  onTestFinished(() => adapter.disconnect())
  const other = createDatabase({ adapter, connectionName: mismatch === 'context' ? 'default' : 'other', dialect: createDialect('sqlite') })
  await createTestTable(other, profiles)
  configureDB(createConnectionManager({ defaultConnection: 'default', connections: { default: db, other } }))
  const lifecycle: string[] = []
  const OtherProfile = defineModel(mismatch === 'table' ? defineGeneratedTable('other_profiles', profiles.columns) : profiles, {
    name: mismatch === 'name' || mismatch === 'table' ? 'OtherProfile' : Profile.definition.name,
    connectionName: mismatch === 'connection' ? 'other' : 'default',
    timestamps: false,
    fillable: ['id', 'name'],
    observers: [{ creating() { lifecycle.push('incompatible') } }],
  })
  const connection = mismatch === 'context' || mismatch === 'connection' ? other : db
  const profile = connection.model(OtherProfile).make({ id: 'profile', name: 'Ada' })
  await expect(owner.saveRelated('profile', profile)).rejects.toThrow('expects related model')
  expect(lifecycle).toEqual([])
  expect(profile.get('ownerId')).toBeUndefined()
  expect(await db.table(profiles).count()).toBe(0)
  expect(await other.table(profiles).count()).toBe(0)
})

it('retains the supplied model tenant scope on relationship updates', async () => {
  const { db, profiles, owner } = await setup('hasOne')
  const TenantProfile = defineModel(profiles, {
    timestamps: false,
    fillable: ['id', 'name'],
    globalScopes: { tenant: query => query.where('tenantId', 1) },
  })
  await db.table(profiles).insert([
    { id: 'allowed', name: 'Allowed', ownerId: 'owner', tenantId: 1 },
    { id: 'blocked', name: 'Blocked', ownerId: 'owner', tenantId: 2 },
  ])
  const allowed = await TenantProfile.findOrFail('allowed')
  const blocked = await TenantProfile.withoutGlobalScopes().findOrFail('blocked')
  allowed.set('name', 'Updated')
  blocked.set('name', 'Forbidden')
  await owner.saveRelated('profile', allowed)
  await expect(owner.saveRelated('profile', blocked)).rejects.toBeInstanceOf(ModelNotFoundException)
  expect(await db.table(profiles).orderBy('id').pluck('name')).toEqual(['Updated', 'Blocked'])
})
