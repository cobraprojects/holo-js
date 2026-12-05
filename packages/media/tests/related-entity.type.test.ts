import { expectTypeOf, it } from 'vitest'
import { belongsToMany, column, defineGeneratedTable, defineModel, hasMany, hasOne, type ModelQueryBuilder, type ModelReference } from '@holo-js/db'
import { collection, conversion, defineMediaModel } from '../src'

const profiles = defineGeneratedTable('related_media_profiles', {
  id: column.string().primaryKey(),
  ownerId: column.string(),
  name: column.string(),
})
const notes = defineGeneratedTable('related_media_notes', {
  id: column.string().primaryKey(),
  profileId: column.string(),
  body: column.string(),
})
const Note = defineModel(notes, { timestamps: false })
const Profile = defineMediaModel(defineModel(profiles, {
  timestamps: false,
  fillable: ['name'],
  relations: { notes: hasMany(() => Note, 'profileId') },
  scopes: {
    named: (query: ModelQueryBuilder<typeof profiles>, name: string) => query.where('name', name),
  },
}), {
  collections: [collection('avatars').disk('private')],
  conversions: [conversion('thumb').width(32)],
})
declare module '@holo-js/db' {
  interface RegisteredModels {
    RelatedMediaProfile: ModelReference<typeof profiles>
  }

  interface RegisteredModelDefinitions {
    RelatedMediaProfile: typeof Profile
  }
}

const owners = defineGeneratedTable('related_media_owners', {
  id: column.string().primaryKey(),
  title: column.string(),
})
const memberships = defineGeneratedTable('related_media_memberships', {
  ownerId: column.string(),
  profileId: column.string(),
  approved: column.boolean(),
})
const Owner = defineModel(owners, {
  timestamps: false,
  relations: {
    profile: hasOne(() => Profile, 'ownerId'),
    profiles: hasMany(() => Profile, 'ownerId'),
    members: belongsToMany(() => Profile, memberships, 'ownerId', 'profileId').as('membership'),
  },
})
const Team = defineModel(owners, {
  timestamps: false,
  relations: { owners: hasMany(() => Owner, 'id') },
})

type ProfileEntity = Awaited<ReturnType<typeof Profile.findOrFail>>

it('preserves concrete related media methods on load and eager loads from plain models', async () => {
  const check = async () => {
    const owner = await Owner.findOrFail('owner')
    const { profile } = await owner.load('profile')
    expectTypeOf(profile).toEqualTypeOf<ProfileEntity | null>()
    if (profile) {
      await profile.getMedia('avatars')
      profile.addMedia(new File(['bytes'], 'file.txt'))
      expectTypeOf(profile.getMedia).parameter(0).toEqualTypeOf<'default' | 'avatars' | undefined>()
      expectTypeOf(profile.getFirstMediaUrl).parameter(1).toEqualTypeOf<'thumb' | undefined>()
      expectTypeOf(profile.name).toEqualTypeOf<string>()
      expectTypeOf(profile.notes).toBeFunction()
    }
    const eager = await Owner.with('profile', 'profiles').firstOrFail()
    expectTypeOf(eager.profile).toEqualTypeOf<ProfileEntity | null>()
    expectTypeOf(eager.profiles).toEqualTypeOf<ProfileEntity[]>()
    Owner.with('profiles', query => query.named('Ada'))
    expectTypeOf(Owner.query().with('profiles', query => query.named('Ada'))).not.toBeNever()
  }
  if (false) await check()
})

it('preserves nested loaded relations and pivot data alongside media extensions', async () => {
  const check = async () => {
    const owner = await Owner.with('profile.notes', 'members.notes').firstOrFail()
    expectTypeOf(owner.profile?.getMedia).toEqualTypeOf<ProfileEntity['getMedia'] | undefined>()
    expectTypeOf(owner.profile?.notes[0]?.body).toEqualTypeOf<string | undefined>()
    expectTypeOf(owner.members[0]?.getFirstMediaUrl).toEqualTypeOf<ProfileEntity['getFirstMediaUrl'] | undefined>()
    expectTypeOf(owner.members[0]?.membership.approved).toEqualTypeOf<boolean | undefined>()
    expectTypeOf(owner.members[0]?.notes[0]?.body).toEqualTypeOf<string | undefined>()
    const team = await Team.with('owners.profiles').firstOrFail()
    expectTypeOf(team.owners[0]?.profiles[0]?.addMedia).toEqualTypeOf<ProfileEntity['addMedia'] | undefined>()
    const loaded = await (await Owner.firstOrFail()).load('profiles.notes', 'members')
    expectTypeOf(loaded.profiles[0]?.getMedia).toEqualTypeOf<ProfileEntity['getMedia'] | undefined>()
    expectTypeOf(loaded.members[0]?.membership.approved).toEqualTypeOf<boolean | undefined>()
    const json = loaded.toJSON()
    expectTypeOf(json.profiles[0]?.notes[0]?.body).toEqualTypeOf<string | undefined>()
    expectTypeOf(json.members[0]?.membership.approved).toEqualTypeOf<boolean | undefined>()
    expectTypeOf<Extract<keyof NonNullable<typeof json.profiles[0]>, 'addMedia' | 'getMedia'>>().toBeNever()
    expectTypeOf<Extract<keyof NonNullable<typeof json.members[0]>, 'addMedia' | 'getMedia'>>().toBeNever()
  }
  if (false) await check()
})

it('preserves concrete media extensions through registered named relations', async () => {
  const NamedOwner = defineModel(owners, {
    timestamps: false,
    relations: { profile: hasOne('RelatedMediaProfile', 'ownerId') },
  })
  const check = async () => {
    const owner = await NamedOwner.with('profile').firstOrFail()
    expectTypeOf(owner.profile?.getMedia).toEqualTypeOf<ProfileEntity['getMedia'] | undefined>()
    expectTypeOf(owner.profile?.getFirstMediaUrl).toEqualTypeOf<ProfileEntity['getFirstMediaUrl'] | undefined>()
  }
  if (false) await check()
})
