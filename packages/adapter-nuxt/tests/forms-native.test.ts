import { effectScope, nextTick, reactive, watchEffect } from 'vue'
import { describe, expect, it, onTestFinished } from 'vitest'
import { field, schema } from '@holo-js/validation'
import { useForm } from '../src/runtime/composables/forms'

const profileSchema = schema({
  email: field.string().required().email(),
  profile: { city: field.string().required() },
  tags: field.array(field.string()).optional(),
})

function withinNativeScope<TValue>(create: () => TValue): TValue {
  const scope = effectScope()
  onTestFinished(() => scope.stop())
  const result = scope.run(create)
  if (!result) throw new Error('The native Vue scope did not initialize')
  return result
}

describe('Nuxt forms with native Vue', () => {
  it.each(['scalar', 'record'] as const)('exposes current %s union values while change validation is pending', async (initial) => {
    let release: (valid: boolean) => void = () => {}
    const pending = new Promise<boolean>((resolve) => { release = resolve })
    let checks = 0
    const contract = schema({ metadata: field.union([field.string(), field.record(field.string())]).customAsync(async () => {
      checks += 1
      return pending
    }) })
    const form = withinNativeScope(() => useForm(contract, {
      validateOn: 'change',
      initialValues: { metadata: initial === 'scalar' ? 'initial' : { color: 'initial' } },
    }))
    try {
      if (initial === 'record') {
        const stale = form.values.metadata
        form.values.metadata = 'plain'
        expect(form.values.metadata).toBe('plain')
        if (typeof stale === 'object') expect(Reflect.set(stale, 'stale', 'ignored')).toBe(false)
        expect(form.values.metadata).toBe('plain')
        await expect.poll(() => checks).toBe(1)
      }
      form.values.metadata = { color: 'blue' }
      await expect.poll(() => checks).toBe(initial === 'record' ? 2 : 1)
      const metadata = form.values.metadata
      if (typeof metadata !== 'object') throw new Error('Expected current record view')
      metadata['a.b'] = 'green'
      expect(Object.keys(metadata)).toEqual(['color', 'a.b'])
      await expect.poll(() => checks).toBe(initial === 'record' ? 3 : 2)
      release(true)
      expect((await form.validate()).data?.metadata).toEqual({ color: 'blue', 'a.b': 'green' })
      expect(form.values.metadata).toBe(metadata)
    } finally {
      release(true)
    }
  })

  it.each(['submit', 'change'] as const)('adds and deletes dynamic record bindings with %s validation', async (validateOn) => {
    const rendered: string[] = []
    const form = withinNativeScope(() => {
      const form = useForm(schema({ metadata: field.record(field.string().required()) }), {
        initialValues: { metadata: {} },
        validateOn,
      })
      const metadata = form.values.metadata
      watchEffect(() => rendered.push(Object.keys(metadata).join(',')))
      return form
    })
    const metadata = form.values.metadata
    metadata.color = 'blue'
    expect(metadata.color).toBe('blue')
    expect(Object.keys(metadata)).toEqual(['color'])
    expect((await form.validate()).data?.metadata).toEqual({ color: 'blue' })
    await nextTick()
    expect(rendered).toContain('color')
    expect(form.values.metadata).toBe(metadata)
    metadata['a.b'] = ''
    expect(Object.keys(metadata)).toEqual(['color', 'a.b'])
    if (validateOn === 'change') {
      await expect.poll(() => form.errors.first('metadata["a.b"]')).toBe('This field is required.')
    } else {
      await form.validate()
    }
    expect(form.errors.first('metadata["a.b"]')).toBe('This field is required.')
    delete metadata.color
    expect(metadata.color).toBeUndefined()
    expect(Object.keys(metadata)).toEqual(['a.b'])
    delete metadata['a.b']
    expect(Object.keys(metadata)).toEqual([])
    if (validateOn === 'change') await expect.poll(() => form.valid).toBe(true)
    await nextTick()
    expect(rendered.at(-1)).toBe('')
    await expect(form.submit()).resolves.toMatchObject({ ok: true, data: { metadata: {} } })
  })

  it.each(['sort', 'reverse', 'fill', 'copyWithin'] as const)('preserves native chaining and return values after %s', async (method) => {
    const form = withinNativeScope(() => useForm(schema({ tags: field.array(field.string()) }), {
      initialValues: { tags: ['b', 'a'] },
    }))
    const tags = form.values.tags
    const result = method === 'fill' ? tags.fill('x') : method === 'copyWithin' ? tags.copyWithin(0, 1) : tags[method]()
    const expected = method === 'fill' ? ['x', 'x'] : method === 'copyWithin' ? ['a', 'a'] : ['a', 'b']
    expect(result).toBe(tags)
    expect(result.push('c')).toBe(3)
    expect(result.splice(0, 1)).toEqual([expected[0]])
    expect((await form.validate()).data?.tags).toEqual([expected[1], 'c'])
  })

  it('copies reactive record views at native state assignment boundaries', async () => {
    const form = withinNativeScope(() => useForm(schema({
      metadata: field.record(field.string()),
      other: field.record(field.string()),
      entries: field.array(field.record(field.string())),
      either: field.union([field.string(), field.record(field.string())]),
    }), {
      initialValues: { metadata: { 'a.b': 'blue' }, other: { color: 'red' }, entries: [], either: 'scalar' },
    }))
    const metadata = form.values.metadata
    form.values.metadata = metadata
    await nextTick()
    expect(form.values.metadata).toBe(metadata)
    expect((await form.validate()).data?.metadata).toEqual({ 'a.b': 'blue' })
    await form.fields.metadata.set(form.values.metadata)
    expect((await form.validate()).data?.metadata).toEqual({ 'a.b': 'blue' })
    form.values.metadata = form.values.other
    await nextTick()
    form.values.other.color = 'green'
    await nextTick()
    expect((await form.validate()).data?.metadata).toEqual({ color: 'red' })
    await form.setValue('metadata', form.values.other)
    form.values.either = form.values.metadata
    form.values.entries.push(form.values.metadata)
    await nextTick()
    form.values.metadata.color = 'navy'
    await nextTick()
    const first = await form.validate()
    expect(first.data?.either).toEqual({ color: 'green' })
    expect(first.data?.entries).toEqual([{ color: 'green' }])
    form.values.entries[0] = form.values.metadata
    await nextTick()
    form.values.metadata.color = 'gold'
    await nextTick()
    expect((await form.validate()).data?.entries).toEqual([{ color: 'navy' }])
  })

  it.each(['scalar', 'record'])('switches %s record unions without mutating form data into view accessors', async (initial) => {
    const contract = schema({ metadata: field.union([field.string(), field.record(field.string())]) })
    const form = withinNativeScope(() => useForm(contract, {
      initialValues: { metadata: initial === 'scalar' ? 'initial' : { color: 'initial' } },
    }))
    await form.setValue('metadata', { 'a.b': 'blue' })
    await nextTick()
    expect(form.values.metadata).toEqual({ 'a.b': 'blue' })
    expect((await form.validate()).data).toEqual({ metadata: { 'a.b': 'blue' } })
    const view = form.values.metadata
    form.values.metadata = { 'a.b': 'updated' }
    await nextTick()
    expect(form.values.metadata).toBe(view)
    expect((await form.validate()).data).toEqual({ metadata: { 'a.b': 'updated' } })
    await form.setValue('metadata', 'plain')
    await nextTick()
    expect(form.values.metadata).toBe('plain')
    form.values.metadata = { color: 'green' }
    await nextTick()
    expect(form.values.metadata).toEqual({ color: 'green' })
    expect((await form.validate()).data).toEqual({ metadata: { color: 'green' } })
    form.values.metadata = 'finished'
    await nextTick()
    expect((await form.validate()).data).toEqual({ metadata: 'finished' })
    form.values.metadata = { 'a.b': 'again' }
    await nextTick()
    expect(form.values.metadata).toEqual({ 'a.b': 'again' })
    expect((await form.validate()).data).toEqual({ metadata: { 'a.b': 'again' } })
  })

  it('reactively edits literal record keys without conflating nested paths', async () => {
    const form = withinNativeScope(() => useForm(schema({ metadata: field.record(field.string().required()) }), {
      validateOn: 'change',
      initialValues: { metadata: { 'a.b': 'blue', '': 'empty', '01': 'leading', '9007199254740993': 'large', toString: 'named' } },
    }))
    expect(form.values.metadata['a.b']).toBe('blue')
    expect(form.values.metadata['']).toBe('empty')
    form.values.metadata['a.b'] = ''
    form.values.metadata[''] = 'changed'
    form.values.metadata['01'] = 'changed'
    form.values.metadata['9007199254740993'] = 'changed'
    await nextTick()
    expect(form.values.metadata).toEqual({ 'a.b': '', '': 'changed', '01': 'changed', '9007199254740993': 'changed', toString: 'named' })
    expect((await form.validate()).errors.first('metadata["a.b"]')).toBe('This field is required.')
    expect(form.fields.metadata.dirty).toBe(true)
    expect(form.fields.metadata.errors).toEqual(['This field is required.'])
    await form.setValue('metadata', { 'a.b': 'restored' })
    await nextTick()
    expect(Object.keys(form.values.metadata)).toEqual(['a.b'])
  })

  it('does not apply invalid record keys to reactive value prototypes', async () => {
    const initialValues = JSON.parse('{"metadata":{"__proto__":{"recordPolluted":true}}}')
    const form = withinNativeScope(() => useForm(schema({ metadata: field.record(field.string()) }), { initialValues }))
    expect(Object.hasOwn(Object.prototype, 'recordPolluted')).toBe(false)
    expect((await form.validate()).valid).toBe(false)
  })

  it('updates native reactive consumers when app code edits scalar and nested values', async () => {
    const rendered: string[] = []
    const form = withinNativeScope(() => {
      const form = useForm(profileSchema, { initialValues: { email: 'ava@example.com', profile: { city: 'Cairo' }, tags: [] } })
      watchEffect(() => rendered.push(`${form.values.email}:${form.values.profile.city}`))
      return form
    })
    form.values.email = 'nora@example.com'
    form.values.profile.city = 'Alexandria'
    await nextTick()
    expect(rendered).toEqual(['ava@example.com:Cairo', 'nora@example.com:Alexandria'])
    expect((await form.validate()).valid).toBe(true)
    await form.setValue('email', 'invalid')
    expect((await form.validate()).valid).toBe(false)
    expect(form.errors.first('email')).toBeDefined()
  })

  it('reactively renders optional nested fields that appear after the form is created', async () => {
    const rendered: string[] = []
    const form = withinNativeScope(() => {
      const form = useForm(schema({ profile: { city: field.string().optional() } }), { initialValues: {} })
      watchEffect(() => rendered.push(form.values.profile?.city ?? 'missing'))
      return form
    })
    await form.setValue('profile.city', 'Cairo')
    await nextTick()
    expect(rendered).toEqual(['missing', 'Cairo'])
  })

  it('tracks native array edits, dirty fields, and the reset baseline', async () => {
    const form = withinNativeScope(() => useForm(profileSchema, { initialValues: { email: 'ava@example.com', profile: { city: 'Cairo' }, tags: ['first'] } }))
    form.values.tags?.push('second')
    await nextTick()
    expect([...form.values.tags ?? []]).toEqual(['first', 'second'])
    expect(form.fields.tags.dirty).toBe(true)
    form.reset({ email: 'nora@example.com', profile: { city: 'Alexandria' }, tags: ['reset'] })
    await nextTick()
    expect([...form.values.tags ?? []]).toEqual(['reset'])
    expect(form.fields.tags.dirty).toBe(false)
  })

  it('rebuilds the real form when reactive app options change', async () => {
    const options = reactive({ initialValues: { email: 'ava@example.com' } })
    const form = withinNativeScope(() => useForm(schema({ email: field.string().required().email() }), options))
    await form.setValue('email', 'edited@example.com')
    options.initialValues = { email: 'nora@example.com' }
    await nextTick()
    expect(form.values.email).toBe('nora@example.com')
    expect(form.fields.email.dirty).toBe(false)
  })

  it('submits native FormData and applies real server failure and success payloads', async () => {
    const form = withinNativeScope(() => useForm(profileSchema, {
      initialValues: { email: 'ava@example.com', profile: { city: 'Cairo' }, tags: [] },
      submitter: ({ formData }) => ({ ok: true, status: 200, data: String(formData.get('profile.city')) }),
    }))
    await expect(form.submit()).resolves.toMatchObject({ ok: true, data: 'Cairo' })
    form.applyServerState({ ok: false, status: 422, submitted: true, valid: false, values: { email: 'invalid', profile: { city: 'Cairo' }, tags: [] }, errors: { email: ['Server rejected the email.'] } })
    await nextTick()
    expect(form.values.email).toBe('invalid')
    expect(form.errors.first('email')).toBe('Server rejected the email.')
    await form.setValue('email', 'nora@example.com')
    await expect(form.submit()).resolves.toMatchObject({ ok: true, data: 'Cairo' })
  })
})
